#!/usr/bin/env node
/**
 * Fact Registry foundation regression test (v0.25.0).
 *
 * What this pins, and why each piece matters:
 *
 * - Model: claims are canonicalised (NFKC + whitespace + case preserved) so a
 *   retried add deduplicates instead of creating a second "fact"; ids are
 *   content-derived and stable; every unbounded field has a limit because facts
 *   are model memory.
 * - Store: one JSON file, atomic temp+fsync+rename writes, a real lock with
 *   dead-pid takeover and a bounded wait, compare-and-swap saves, and corruption
 *   that raises an actionable error instead of being silently replaced. Two
 *   concurrent child processes must produce exactly one winner.
 * - Registry: dedupe, per-fact revisions/CAS, legal status transitions,
 *   supersede cycles, and promotion only through injected validators.
 * - Promotion: pass -> verified; unknown/missing evidence -> unverified;
 *   any failure -> quarantined; a hypothesis is never auto-promoted; there is
 *   no "the task succeeded" shortcut.
 * - Invalidation: a real temporary Git repository proves expiry, path changes,
 *   moved paths, content-hash drift and a commit that is not an ancestor of
 *   HEAD; injected/no-Git contexts must return unknown, never valid.
 *
 * Everything runs offline in a throwaway temp directory: `DSH_HOME`,
 * `HINDSIGHT_CONFIG` and `HINDSIGHT_TUNER_FACT_DIR` point inside it before any
 * plugin module is imported, so the real user home is never touched. Git is
 * invoked with arrays only, `windowsHide`, and per-command `-c` identity so a
 * fresh CI machine without `user.name` still works. When Git is unavailable the
 * Git-dependent checks print a skip note instead of failing.
 *
 * Zero dependencies. Run: `node test/facts.mjs`.
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-facts-'))

// Isolate the environment BEFORE importing anything that can resolve the tuner
// storage directory. The store module only reads these lazily, but setting them
// first makes the intent explicit and keeps a future import-time read safe.
process.env.DSH_HOME = join(scratch, 'home')
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
process.env.HINDSIGHT_TUNER_FACT_DIR = join(scratch, 'default-facts-dir')

const facts = await import('../lib/facts/index.js')
const {
  EVIDENCE_TYPES,
  FACT_STATUSES,
  FACT_TYPES,
  FactConflictError,
  FactLimitError,
  FactStoreError,
  FactValidationError,
  MAX_EVIDENCE_REFS,
  PROMOTION_POLICY,
  claimHash,
  createFactRecord,
  createFactRegistry,
  createFileFactStore,
  evaluatePromotion,
  evaluateValidity,
  factIdFor,
  factScopeKey,
  findDuplicate,
  normalizeClaim,
  normalizeFactInput,
  resolveEvidencePath,
  validateFactInput,
  validateFactRecord,
  validateSupersedes,
} = facts

let checks = 0
const skipped = []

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

function skip(name, why) {
  skipped.push(name)
  console.log(`skip ${name} (${why})`)
}

process.on('exit', () => {
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {
    // Test-only cleanup.
  }
})

// ---------------------------------------------------------------------------
// Scratch helpers
// ---------------------------------------------------------------------------

function freshDir(name) {
  const dir = join(scratch, 'dirs', name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function newStore(name, options = {}) {
  return createFileFactStore({ dir: freshDir(name), ...options })
}

function newRegistry(name, options = {}) {
  const store = options.store ?? newStore(name, options.storeOptions)
  const events = []
  const registry = createFactRegistry({
    store,
    onEvent: (event, payload) => events.push({ event, payload }),
    ...options.registryOptions,
  })
  return { store, registry, events }
}

function factInput(overrides = {}) {
  return {
    type: 'convention',
    claim: 'Use zero-dependency ESM for every lib module',
    scope: { projectId: 'facts-project' },
    evidenceRefs: [
      { type: 'source-code', uri: 'lib/facts/model.js', contentHash: 'a'.repeat(64) },
    ],
    ...overrides,
  }
}

function makeRecord(overrides = {}, options = {}) {
  const input = normalizeFactInput({
    type: 'convention',
    claim: 'Store state atomically with a temporary file and rename',
    scope: { projectId: 'store-project' },
    ...overrides,
  })
  return createFactRecord(input, {
    factId: options.factId ?? factIdFor(input, options.taken ? { taken: options.taken } : undefined),
    now: options.now ?? new Date().toISOString(),
  })
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function fakeValidators(statuses, overrides = {}) {
  const results = statuses.map((status, index) => ({
    index,
    status,
    validatorId: overrides.validatorId ?? 'fake',
    method: overrides.method ?? 'fake-validation',
  }))
  return {
    validateAll: async () => ({
      results,
      coverage: {
        total: results.length,
        passed: results.filter((entry) => entry.status === 'pass').length,
        failed: results.filter((entry) => entry.status === 'fail').length,
        unknown: results.filter((entry) => entry.status === 'unknown').length,
        evidenceRefs: results.map((entry) => ({ ...entry, type: 'source-code' })),
      },
      allPassed: results.length > 0 && results.every((entry) => entry.status === 'pass'),
      anyFailed: results.some((entry) => entry.status === 'fail'),
      unknowns: results.filter((entry) => entry.status === 'unknown').length,
      ...(overrides.extraCoverage ?? {}),
    }),
  }
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

check('model vocabularies are the documented frozen sets', () => {
  assert.deepEqual([...FACT_TYPES], [
    'preference', 'convention', 'architecture-fact', 'experience', 'procedure', 'decision', 'hypothesis',
  ])
  assert.deepEqual([...FACT_STATUSES], [
    'candidate', 'verified', 'unverified', 'quarantined', 'superseded', 'invalidated',
  ])
  assert.deepEqual([...EVIDENCE_TYPES], [
    'git-diff', 'test-result', 'source-code', 'runtime-trace', 'user-confirmation', 'formal-proof', 'config-value',
  ])
  assert.ok(Object.isFrozen(FACT_TYPES))
  assert.ok(Object.isFrozen(FACT_STATUSES))
})

check('normalizeClaim applies NFKC, collapses whitespace and preserves case', () => {
  assert.equal(normalizeClaim('  Use   ESM\nin lib  '), 'Use ESM in lib')
  assert.equal(normalizeClaim('Ｆｕｌｌ　ｗｉｄｔｈ'), 'Full width')
  assert.equal(normalizeClaim('Use ESM'), 'Use ESM')
  assert.equal(normalizeClaim('use esm'), 'use esm')
  assert.throws(() => normalizeClaim(42), FactValidationError)
})

check('claimHash is stable across formatting variants but not across case', () => {
  assert.equal(claimHash('Use   ESM\n'), claimHash('Use ESM'))
  assert.notEqual(claimHash('Use ESM'), claimHash('use esm'))
  assert.match(claimHash('Use ESM'), /^[0-9a-f]{64}$/)
})

check('validateFactInput collects every problem instead of only the first', () => {
  const result = validateFactInput({
    type: 'not-a-type',
    claim: '',
    scope: {},
    evidenceRefs: [{ type: 'source-code', uri: 'x', contentHash: 'not-a-hash', result: 'maybe' }],
    validity: { expiresAt: 'tomorrow' },
    surprise: true,
  })
  assert.equal(result.ok, false)
  assert.ok(result.issues.length >= 5, `expected several issues, got ${JSON.stringify(result.issues)}`)
  assert.ok(result.issues.some((issue) => issue.includes('type must be one of')))
  assert.ok(result.issues.some((issue) => issue.includes('scope.projectId')))
  assert.ok(result.issues.some((issue) => issue.includes('contentHash')))
  assert.ok(result.issues.some((issue) => issue.includes('expiresAt')))
  assert.ok(result.issues.some((issue) => issue.includes('unknown field "surprise"')))
})

check('validateFactInput rejects over-long and control-character claims', () => {
  assert.ok(validateFactInput(factInput({ claim: 'x'.repeat(2001) })).issues.some((issue) => issue.includes('at most 2000')))
  assert.ok(validateFactInput(factInput({ claim: 'nul\u0000inside' })).issues.some((issue) => issue.includes('control characters')))
  assert.equal(validateFactInput(factInput({ claim: 'a\nb\tc' })).ok, true, 'newlines/tabs collapse to spaces')
  assert.equal(validateFactInput(factInput({ claim: '   ' })).ok, false)
  // Surrogate pair codepoint length & NFKC normalization parity
  assert.equal(validateFactInput(factInput({ claim: '🚀'.repeat(2000) })).ok, true, '2000 astral code points fit within MAX_CLAIM_CHARS')
  assert.ok(validateFactInput(factInput({ claim: '🚀'.repeat(2001) })).issues.some((issue) => issue.includes('at most 2000')))
  assert.equal(normalizeFactInput(factInput({ claim: 'ＡＢＣ\u00a0  def' })).claim, 'ABC def', 'non-ASCII NFKC + NBSP collapse stays exact')
  assert.equal(normalizeFactInput(factInput({ claim: 'clean ascii claim' })).claim, 'clean ascii claim')
  assert.equal(normalizeFactInput(factInput({ claim: '  leading\t\nand  trailing  ' })).claim, 'leading and trailing')
})

check('validateFactInput bounds evidence refs, commit shas, results and supersedes', () => {
  const tooMany = Array.from({ length: MAX_EVIDENCE_REFS + 1 }, (_, index) => ({
    type: 'source-code', uri: `lib/file-${index}.js`,
  }))
  assert.ok(validateFactInput(factInput({ evidenceRefs: tooMany })).issues.some((issue) => issue.includes('at most 8')))
  assert.ok(validateFactInput(factInput({ evidenceRefs: [{ type: 'source-code', uri: 'x', commitSha: 'not-hex!' }] }))
    .issues.some((issue) => issue.includes('commit sha')))
  assert.ok(validateFactInput(factInput({ evidenceRefs: [{ type: 'source-code', uri: 'x', result: 'maybe' }] }))
    .issues.some((issue) => issue.includes('result must be one of')))
  assert.ok(validateFactInput(factInput({ supersedes: ['not-a-fact-id'] })).issues.some((issue) => issue.includes('fact id')))
  assert.ok(validateFactInput(factInput({ scope: { projectId: 'p', nope: 'x' } }))
    .issues.some((issue) => issue.includes('unknown field "nope"')))
})

check('normalizeFactInput canonicalises refs and dedupes source memory ids', () => {
  const normalized = normalizeFactInput({
    type: 'architecture-fact',
    claim: '  The registry is append-only  ',
    scope: { projectId: '  proj  ', branch: ' main ' },
    evidenceRefs: [{
      type: 'git-diff',
      uri: 'lib/facts/store.js',
      commitSha: 'ABCDEF1',
      contentHash: 'B'.repeat(64),
      validatorId: 'git',
      result: 'pass',
    }],
    sourceMemoryIds: ['doc-1', 'doc-1', 'doc-2'],
    validity: { expiresAt: 1_700_000_000_000 },
  })
  assert.equal(normalized.claim, 'The registry is append-only')
  assert.equal(normalized.scope.projectId, 'proj')
  assert.equal(normalized.scope.branch, 'main')
  assert.equal(normalized.evidenceRefs[0].commitSha, 'abcdef1')
  assert.equal(normalized.evidenceRefs[0].contentHash, 'b'.repeat(64))
  assert.deepEqual(normalized.sourceMemoryIds, ['doc-1', 'doc-2'])
  assert.equal(normalized.claimHash, claimHash('The registry is append-only'))
})

check('factIdFor is stable, scope/type aware and supports a collision suffix', () => {
  const base = { type: 'convention', claim: 'Use ESM', scope: { projectId: 'p1' } }
  const variant = { type: 'convention', claim: '  Use   ESM ', scope: { projectId: 'p1' } }
  const id = factIdFor(base)
  assert.match(id, /^fact-[0-9a-f]{16}$/)
  assert.equal(factIdFor(variant), id, 'formatting-only claim variants are the same fact')
  assert.notEqual(factIdFor({ ...base, scope: { projectId: 'p2' } }), id)
  assert.notEqual(factIdFor({ ...base, type: 'decision' }), id)
  assert.equal(factIdFor(base, { taken: new Set([id]) }), `${id}-2`)
  assert.equal(factIdFor(base, { taken: [id, `${id}-2`] }), `${id}-3`)
  assert.equal(factScopeKey({ projectId: 'p1' }), factScopeKey({ tenantId: undefined, projectId: 'p1' }))
})

check('validateFactRecord accepts a canonical record and rejects tampering', () => {
  const record = makeRecord()
  assert.deepEqual(validateFactRecord(record), { ok: true, issues: [] })
  const denormalized = { ...record, claim: `  ${record.claim}  ` }
  assert.equal(validateFactRecord(denormalized).ok, false)
  const unknownField = { ...record, statuss: 'verified' }
  assert.equal(validateFactRecord(unknownField).ok, false)
  const negativeRevision = { ...record, revision: 0 }
  assert.equal(validateFactRecord(negativeRevision).ok, false)
  const selfSupersede = { ...record, supersedes: [record.factId] }
  const selfValidation = validateFactRecord(selfSupersede)
  assert.equal(selfValidation.ok, false)
  assert.ok(selfValidation.issues.some((issue) => issue.includes('cannot supersede itself')))
})

check('findDuplicate matches scope+type+claim hash only', () => {
  const record = makeRecord()
  const map = { [record.factId]: record }
  assert.ok(findDuplicate(map, normalizeFactInput(factInput({ claim: record.claim, type: record.type, scope: record.scope }))))
  assert.equal(findDuplicate(map, normalizeFactInput(factInput({
    claim: record.claim, type: record.type, scope: { projectId: record.scope.projectId, branch: 'other' },
  }))), null)
  assert.equal(findDuplicate(map, normalizeFactInput(factInput({ claim: 'different claim', scope: record.scope }))), null)
})

check('validateSupersedes rejects missing targets, self edges and cycles', () => {
  const a = `fact-${'a'.repeat(16)}`
  const b = `fact-${'b'.repeat(16)}`
  const map = {
    [a]: { factId: a, supersedes: [] },
    [b]: { factId: b, supersedes: [a] },
  }
  assert.ok(validateSupersedes({ newId: a, oldIds: [b], facts: map }).issues.some((issue) => issue.includes('cycle')))
  assert.ok(validateSupersedes({ newId: a, oldIds: [a], facts: map }).issues.some((issue) => issue.includes('itself')))
  assert.ok(validateSupersedes({ newId: a, oldIds: ['fact-deadbeefdeadbeef'], facts: map })
    .issues.some((issue) => issue.includes('does not exist')))
  assert.equal(validateSupersedes({ newId: a, oldIds: [b], facts: { [a]: map[a], [b]: { factId: b, supersedes: [] } } }).ok, true)
})

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

check('a missing store file is an empty registry, not corruption', () => {
  const store = newStore('missing')
  const state = store.load()
  assert.equal(state.schema, 'dsh-hindsight-tuner/fact-registry@1')
  assert.equal(state.revision, 0)
  assert.equal(state.updatedAt, null)
  assert.deepEqual(state.facts, {})
  assert.equal(existsSync(store.path), false)
  assert.equal(store.status().ok, true)
  assert.equal(store.status().exists, false)
})

check('store round-trips facts, bumps revision and writes pretty JSON', () => {
  const store = newStore('roundtrip')
  const record = makeRecord()
  const written = store.save({ facts: { [record.factId]: record } })
  assert.equal(written.revision, 1)
  assert.equal(typeof written.updatedAt, 'string')
  const raw = readFileSync(store.path, 'utf8')
  assert.ok(raw.endsWith('\n'))
  assert.ok(raw.includes('\n  "schema"'), 'pretty-printed for reviewable diffs')
  const loaded = store.load()
  assert.equal(loaded.revision, 1)
  assert.deepEqual(loaded.facts[record.factId], record)
  const second = store.save({ facts: loaded.facts })
  assert.equal(second.revision, 2, 'writes without CAS still bump the revision')
})

check('save enforces compare-and-swap with the live revision', () => {
  const store = newStore('cas')
  const record = makeRecord()
  store.save({ facts: { [record.factId]: record } })
  assert.throws(
    () => store.save({ facts: {} }, { expectedRevision: 0 }),
    (error) => error instanceof FactConflictError
      && error.currentRevision === 1
      && error.expectedRevision === 0
      && error.kind === 'cas',
  )
  const third = store.save({ facts: { [record.factId]: record } }, { expectedRevision: 1 })
  assert.equal(third.revision, 2)
})

check('mutate reads and writes under the lock and aborts without writing on throw', () => {
  const store = newStore('mutate')
  const record = makeRecord()
  const after = store.mutate((draft) => {
    draft.facts[record.factId] = record
  })
  assert.equal(after.revision, 1)
  assert.throws(
    () => store.mutate(() => {
      throw new FactValidationError('nope')
    }),
    FactValidationError,
  )
  assert.equal(store.load().revision, 1, 'a throwing callback leaves the revision alone')
  const unchanged = store.mutate(() => false)
  assert.equal(unchanged.revision, 1, 'returning false skips the write')
  assert.throws(
    () => store.mutate(async () => {}),
    (error) => error instanceof FactStoreError && /promise/.test(error.message),
  )
  assert.throws(() => store.mutate(() => {}, { expectedRevision: 99 }), FactConflictError)
})

check('a corrupt store file raises an actionable error and is never silently overwritten', () => {
  const store = newStore('corrupt')
  mkdirSync(dirname(store.path), { recursive: true })
  writeFileSync(store.path, '{"schema": "dsh-hindsight-tuner/fact-registry@1", "revision": 4, "facts": {', 'utf8')
  const before = readFileSync(store.path, 'utf8')
  assert.throws(
    () => store.load(),
    (error) => error instanceof FactStoreError
      && error.kind === 'corrupt'
      && error.message.includes(store.path)
      && /not valid JSON/.test(error.message)
      && /inspect/.test(error.message),
  )
  assert.throws(() => store.mutate(() => {}), FactStoreError)
  assert.equal(readFileSync(store.path, 'utf8'), before, 'mutate must not replace corrupt bytes')
  assert.throws(() => store.save({ facts: {} }), FactStoreError)
  const status = store.status()
  assert.equal(status.ok, false)
  assert.equal(status.corrupt, true)
  const recovered = store.save({ facts: {} }, { recover: true })
  assert.equal(recovered.revision, 1, 'explicit recovery resets the CAS counter')
  assert.deepEqual(store.load().facts, {})
})

check('store rejects schema mismatches and invalid records in the file', () => {
  const store = newStore('bad-schema')
  mkdirSync(dirname(store.path), { recursive: true })
  writeFileSync(store.path, `${JSON.stringify({ schema: 'other/schema@9', revision: 1, updatedAt: null, facts: {} })}\n`)
  assert.throws(() => store.load(), (error) => error instanceof FactStoreError && /schema/.test(error.message))

  const record = makeRecord()
  writeFileSync(store.path, `${JSON.stringify({
    schema: 'dsh-hindsight-tuner/fact-registry@1',
    revision: 1,
    updatedAt: new Date().toISOString(),
    facts: { [record.factId]: { ...record, claim: `  ${record.claim}  ` } },
  })}\n`)
  assert.throws(() => store.load(), (error) => error instanceof FactStoreError && /invalid fact/.test(error.message))
})

check('store enforces fact-count and file-size bounds', () => {
  const small = newStore('bounds-count', { maxFacts: 2 })
  const first = makeRecord({ claim: 'first bounded claim' })
  const second = makeRecord({ claim: 'second bounded claim' })
  const third = makeRecord({ claim: 'third bounded claim' })
  assert.throws(
    () => small.save({ facts: {
      [first.factId]: first,
      [second.factId]: second,
      [third.factId]: third,
    } }),
    (error) => error instanceof FactLimitError && /full/.test(error.message),
  )
  const tiny = newStore('bounds-bytes', { maxBytes: 1200 })
  const bulky = makeRecord({ claim: `bulk ${'x'.repeat(1200)}` })
  assert.throws(
    () => tiny.save({ facts: { [bulky.factId]: bulky } }),
    (error) => error instanceof FactLimitError && /byte limit/.test(error.message),
  )
})

check('the store lock reclaims a dead pid but waits for a live one', () => {
  const store = newStore('lock', { lockTimeoutMs: 200 })
  mkdirSync(dirname(store.path), { recursive: true })
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
  assert.ok(Number.isInteger(dead.pid))
  writeFileSync(`${store.path}.lock`, `${dead.pid}:0:dead-token`, 'utf8')
  const written = store.save({ facts: {} })
  assert.equal(written.revision, 1, 'a lock naming a dead pid is reclaimed')
  assert.equal(existsSync(`${store.path}.lock`), false)

  writeFileSync(`${store.path}.lock`, `${process.pid}:${selfStartTicks()}:live-token`, 'utf8')
  try {
    assert.throws(
      () => store.save({ facts: {} }),
      (error) => error instanceof FactStoreError
        && error.kind === 'locked'
        && error.message.includes('.lock'),
    )
  } finally {
    unlinkSync(`${store.path}.lock`)
  }
  assert.equal(store.load().revision, 1, 'the live lock did not corrupt the registry')
})

function selfStartTicks() {
  if (process.platform !== 'linux') return 0
  try {
    const stat = readFileSync('/proc/self/stat', 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ticks = Number(fields[19])
    return Number.isFinite(ticks) ? ticks : 0
  } catch {
    return 0
  }
}

check('atomic writes leave no temp file and sweep stale leftovers', () => {
  const store = newStore('atomic')
  const record = makeRecord()
  store.save({ facts: { [record.factId]: record } })
  const leftovers = (() => {
    try {
      return readFileSync(store.path, 'utf8')
    } catch {
      return ''
    }
  })()
  assert.ok(leftovers.length > 0)
  assert.doesNotThrow(() => JSON.parse(leftovers))

  const staleTemp = `${store.path}.tmp-stale-test`
  writeFileSync(staleTemp, 'partial garbage')
  const old = new Date(Date.now() - 120_000)
  utimesSync(staleTemp, old, old)
  const freshTemp = `${store.path}.tmp-fresh-test`
  writeFileSync(freshTemp, 'a live writer could still own this')
  store.save({ facts: store.load().facts })
  assert.equal(existsSync(staleTemp), false, 'stale temp files are removed under the lock')
  assert.equal(existsSync(freshTemp), true, 'young temp files are left alone')
  unlinkSync(freshTemp)
})

check('store load, save, and mutate preserve snapshot isolation across mutations', () => {
  const store = newStore('isolation')
  const record = makeRecord()
  const expectedClaim = record.claim
  const inputState = { facts: { [record.factId]: record } }
  const saved = store.save(inputState)
  inputState.facts[record.factId].claim = 'mutated caller input'
  saved.facts[record.factId].claim = 'mutated save return'
  const loaded = store.load()
  assert.equal(loaded.facts[record.factId].claim, expectedClaim, 'disk state is isolated from caller and return mutations')
  loaded.facts[record.factId].claim = 'mutated loaded snapshot'
  assert.equal(store.load().facts[record.factId].claim, expectedClaim, 'subsequent load() returns a fresh snapshot')

  const aborted = store.mutate((draft) => {
    draft.facts[record.factId].claim = 'mutated draft before abort'
    return false
  })
  assert.equal(aborted.revision, 1, 'returning false skips write and keeps revision unchanged')
  assert.equal(aborted.facts[record.factId].claim, expectedClaim, 'aborted mutate returns unmutated snapshot')

  const callerDraftRef = makeRecord({}, { factId: 'fact-' + 'c'.repeat(16) })
  const mutated = store.mutate((draft) => {
    draft.facts[callerDraftRef.factId] = callerDraftRef
  })
  callerDraftRef.claim = 'mutated external object after mutate'
  assert.equal(mutated.facts['fact-' + 'c'.repeat(16)].claim, expectedClaim)
  assert.deepEqual(Object.keys(store), ['path', 'dir', 'load', 'save', 'mutate', 'status'], 'enumerable store API stays unchanged')
})

check('cached store/registry reads stay isolated, notice external writes, and clone custom stores', () => {
  const { store, registry } = newRegistry('cache-isolation')
  const added = registry.add(factInput({ claim: 'Cached registry claim stays isolated' }))
  const baseline = added.claim

  // Mutate results from cached get(), list(), snapshot()
  const got = registry.get(added.factId)
  got.claim = 'mutated get'
  got.evidenceRefs.push({ type: 'user-confirmation', uri: 'tampered' })
  assert.equal(registry.get(added.factId).claim, baseline)
  assert.equal(registry.get(added.factId).evidenceRefs.length, 1)

  const listed = registry.list()
  listed[0].claim = 'mutated list'
  assert.equal(registry.list()[0].claim, baseline)

  const snap = registry.snapshot()
  snap.facts[added.factId].claim = 'mutated snapshot'
  assert.equal(registry.snapshot().facts[added.factId].claim, baseline)

  // Same-tick external rewrite & corruption must bypass raw cache immediately
  const rawState = JSON.parse(readFileSync(store.path, 'utf8'))
  rawState.facts[added.factId].claim = 'Externally rewritten same tick'
  writeFileSync(store.path, `${JSON.stringify(rawState, null, 2)}\n`, 'utf8')
  assert.equal(registry.get(added.factId).claim, 'Externally rewritten same tick')

  writeFileSync(store.path, '{not valid json', 'utf8')
  assert.throws(() => registry.get(added.factId), FactStoreError)

  // Custom in-memory store (without internal detached symbol) still gets full clone isolation
  const rec = makeRecord({ claim: 'Custom store claim' })
  const customState = { schema: 'dsh-hindsight-tuner/fact-registry@1', revision: 1, updatedAt: rec.updatedAt, facts: { [rec.factId]: rec } }
  const customStore = {
    load: () => customState,
    mutate: (fn) => {
      const result = fn(customState)
      return result === false ? customState : customState
    },
  }
  const customReg = createFactRegistry({ store: customStore })
  const customGot = customReg.get(rec.factId)
  customGot.claim = 'tampered via get'
  const customListed = customReg.list()
  customListed[0].claim = 'tampered via list'
  const customSnap = customReg.snapshot()
  customSnap.facts[rec.factId].claim = 'tampered via snapshot'
  assert.equal(customState.facts[rec.factId].claim, 'Custom store claim', 'custom non-detached stores remain isolated')
})

const CONCURRENT_CHILD_SOURCE = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [moduleUrl, dir, barrierDir, name] = process.argv.slice(2)
const facts = await import(moduleUrl)
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

writeFileSync(join(barrierDir, \`ready-\${name}\`), '1')
const readyDeadline = Date.now() + 5000
while (!existsSync(join(barrierDir, 'ready-a')) || !existsSync(join(barrierDir, 'ready-b'))) {
  if (Date.now() > readyDeadline) break
  await sleep(10)
}

const store = facts.createFileFactStore({ dir })
const state = store.load()
writeFileSync(join(barrierDir, \`loaded-\${name}\`), String(state.revision))
const loadedDeadline = Date.now() + 5000
while (!existsSync(join(barrierDir, 'loaded-a')) || !existsSync(join(barrierDir, 'loaded-b'))) {
  if (Date.now() > loadedDeadline) break
  await sleep(10)
}

const input = facts.normalizeFactInput({
  type: 'convention',
  claim: \`Concurrent writer \${name} owns this distinct claim\`,
  scope: { projectId: 'concurrency' },
})
const record = facts.createFactRecord(input, {
  factId: facts.factIdFor(input),
  now: new Date().toISOString(),
})
try {
  store.save({ facts: { [record.factId]: record } }, { expectedRevision: state.revision })
  console.log('WIN revision=' + store.load().revision)
} catch (error) {
  console.log(\`LOSS \${error.name} currentRevision=\${error.currentRevision}\`)
  process.exitCode = error instanceof facts.FactConflictError && error.currentRevision === state.revision + 1 ? 0 : 3
}
`


await checkAsync('two concurrent child processes produce exactly one CAS winner', async () => {
  const dir = freshDir('concurrent')
  const barrierDir = freshDir('concurrent-barrier')
  const moduleUrl = pathToFileURL(resolve(ROOT, 'lib/facts/index.js')).href
  const childScript = join(scratch, 'concurrent-child.mjs')
  writeFileSync(childScript, CONCURRENT_CHILD_SOURCE, 'utf8')

  const spawnChild = (name) => new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [childScript, moduleUrl, dir, barrierDir, name], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', rejectRun)
    child.on('close', (code) => resolveRun({ name, code, stdout: stdout.trim(), stderr: stderr.trim() }))
  })

  const [first, second] = await Promise.all([spawnChild('a'), spawnChild('b')])
  const outcomes = [first, second]
  for (const outcome of outcomes) {
    assert.equal(outcome.code, 0, `${outcome.name} child failed: ${outcome.stderr}`)
  }
  const wins = outcomes.filter((outcome) => outcome.stdout.startsWith('WIN'))
  const losses = outcomes.filter((outcome) => outcome.stdout.startsWith('LOSS'))
  assert.equal(wins.length, 1, `exactly one writer may win, got ${JSON.stringify(outcomes.map((o) => o.stdout))}`)
  assert.equal(losses.length, 1)
  assert.match(losses[0].stdout, /FactConflictError/)
  assert.match(losses[0].stdout, /currentRevision=1/)
  const store = createFileFactStore({ dir })
  const state = store.load()
  assert.equal(state.revision, 1)
  assert.equal(Object.keys(state.facts).length, 1)
})


// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

check('registry add stores a candidate revision 1 with a stable content id', () => {
  const { registry, events, store } = newRegistry('registry-add')
  const record = registry.add(factInput())
  assert.match(record.factId, /^fact-[0-9a-f]{16}$/)
  assert.equal(record.revision, 1)
  assert.equal(record.status, 'candidate')
  assert.equal(record.claim, 'Use zero-dependency ESM for every lib module')
  assert.equal(record.verificationMethod, null)
  assert.equal(record.verifiedAt, null)
  for (const field of ['factId', 'revision', 'type', 'claim', 'scope', 'validity', 'evidenceRefs',
    'sourceMemoryIds', 'status', 'verificationMethod', 'verifiedAt', 'supersedes', 'createdAt', 'updatedAt']) {
    assert.ok(Object.prototype.hasOwnProperty.call(record, field), `record is missing ${field}`)
  }
  assert.equal(store.load().revision, 1)
  const added = events.find((entry) => entry.event === 'fact_added')
  assert.ok(added)
  assert.equal(added.payload.claim, undefined, 'journal rows must not carry claim text')
  assert.equal(added.payload.factId, record.factId)
})

check('registry add deduplicates by scope+type+claim hash', () => {
  const { registry } = newRegistry('registry-dedupe')
  const first = registry.add(factInput())
  assert.throws(
    () => registry.add(factInput({ claim: '  Use   zero-dependency ESM for every lib module  ' })),
    (error) => error instanceof FactConflictError
      && error.kind === 'duplicate'
      && error.factId === first.factId
      && /already exists/.test(error.message),
  )
  const otherProject = registry.add(factInput({ scope: { projectId: 'other-project' } }))
  assert.notEqual(otherProject.factId, first.factId)
  const otherBranch = registry.add(factInput({ scope: { projectId: 'facts-project', branch: 'feature/x' } }))
  assert.notEqual(otherBranch.factId, first.factId)
  assert.equal(registry.list({ projectId: 'facts-project' }).length, 2)
})

check('registry get returns a copy or null and list filters deterministically', () => {
  const { registry } = newRegistry('registry-list')
  const first = registry.add(factInput({ claim: 'first claim about the registry', type: 'convention', evidenceRefs: [] }))
  const second = registry.add(factInput({ claim: 'second claim about decisions', type: 'decision', scope: { projectId: 'p2', taskId: 'task-7' }, evidenceRefs: [] }))
  const third = registry.add(factInput({
    claim: 'third claim citing a path',
    evidenceRefs: [{ type: 'source-code', uri: 'lib/facts/store.js' }],
  }))
  assert.equal(registry.get('fact-0000000000000000'), null)
  const fetched = registry.get(first.factId)
  fetched.claim = 'mutated copy'
  assert.equal(registry.get(first.factId).claim, 'first claim about the registry')
  assert.deepEqual(registry.list().map((record) => record.factId), [first.factId, second.factId, third.factId])
  assert.deepEqual(registry.list({ type: 'decision' }).map((record) => record.factId), [second.factId])
  assert.deepEqual(registry.list({ projectId: 'p2' }).map((record) => record.factId), [second.factId])
  assert.deepEqual(registry.list({ taskId: 'task-7' }).map((record) => record.factId), [second.factId])
  assert.deepEqual(registry.list({ path: 'lib/facts' }).map((record) => record.factId), [third.factId])
  assert.deepEqual(registry.list({ path: 'lib/other' }), [])
  assert.deepEqual(registry.list({ status: ['candidate'] }).length, 3)
})

await checkAsync('registry update bumps per-fact revisions, enforces CAS and resets stale verification', async () => {
  const { registry, events } = newRegistry('registry-update')
  const record = registry.add(factInput())
  assert.throws(() => registry.update(record.factId, { claim: 'x' }, { expectedRevision: 9 }), (error) =>
    error instanceof FactConflictError && error.currentRevision === 1 && error.expectedRevision === 9)
  assert.throws(() => registry.update(record.factId, { factId: 'fact-aaaaaaaaaaaaaaaa' }), FactValidationError)
  assert.throws(() => registry.update(record.factId, { status: 'verified' }), /validator registry/)
  assert.throws(() => registry.update('fact-0000000000000000', { claim: 'x' }), /does not exist/)

  // Promote first so the reset-on-edit rule can be observed.
  await registry.promote(record.factId, { validators: fakeValidators(['pass']) })
  assert.equal(registry.get(record.factId).status, 'verified')

  const updated = registry.update(record.factId, {
    claim: 'Use zero-dependency ESM in every lib module, no exceptions',
    evidenceRefs: [{ type: 'source-code', uri: 'lib/facts/model.js' }],
  }, { expectedRevision: 2 })
  assert.equal(updated.revision, 3)
  assert.equal(updated.claim, 'Use zero-dependency ESM in every lib module, no exceptions')
  assert.equal(updated.status, 'unverified', 'editing evidence must not keep old verification')
  assert.equal(updated.verifiedAt, null)
  assert.equal(updated.createdAt, record.createdAt)
  assert.ok(events.some((entry) => entry.event === 'fact_updated'))

  const changedStatus = registry.update(record.factId, { status: 'quarantined' }, { expectedRevision: 3 })
  assert.equal(changedStatus.revision, 4)
  assert.equal(changedStatus.status, 'quarantined')
  assert.throws(() => registry.update(record.factId, { status: 'verified' }), /validator registry/)
})

check('registry invalidate is terminal, idempotent and records a reason', () => {
  const { registry, events } = newRegistry('registry-invalidate')
  const record = registry.add(factInput())
  const invalidated = registry.invalidate(record.factId, { reason: 'false after refactor', commit: 'abcdef1234567' })
  assert.equal(invalidated.status, 'invalidated')
  assert.equal(invalidated.validity.invalidatedAtCommit, 'abcdef1234567')
  assert.ok(invalidated.verificationReasons.includes('false after refactor'))
  const revision = invalidated.revision
  const again = registry.invalidate(record.factId, { reason: 'ignored' })
  assert.equal(again.status, 'invalidated')
  assert.equal(again.revision, revision, 'invalidating twice must not bump the revision')
  assert.throws(() => registry.update(record.factId, { claim: 'edited history' }), /terminal/)
  assert.ok(events.filter((entry) => entry.event === 'fact_invalidated').length === 1)
})

check('registry supersede links facts, rejects cycles/second successors and is idempotent', () => {
  const { registry, events } = newRegistry('registry-supersede')
  const oldFact = registry.add(factInput({ claim: 'Old convention: use CommonJS modules' }))
  const newFact = registry.add(factInput({ claim: 'New convention: use ESM modules' }))
  const resolved = registry.supersede(oldFact.factId, newFact.factId)
  assert.equal(resolved.oldFact.status, 'superseded')
  assert.equal(resolved.newFact.supersedes.includes(oldFact.factId), true)
  assert.equal(resolved.oldFact.revision, 2)
  assert.equal(resolved.newFact.revision, 2)
  const repeat = registry.supersede(oldFact.factId, newFact.factId)
  assert.equal(repeat.oldFact.revision, 2, 'repeating the same supersede must not bump revisions')
  assert.throws(() => registry.supersede(oldFact.factId, oldFact.factId), /itself/)
  assert.throws(() => registry.supersede(oldFact.factId, 'fact-0000000000000000'), /does not exist/)
  const third = registry.add(factInput({ claim: 'Third claim trying to replace the same fact' }))
  assert.throws(() => registry.supersede(oldFact.factId, third.factId), /already superseded/)
  assert.throws(() => registry.invalidate(oldFact.factId, { reason: 'nope' }), /superseded/)
  assert.ok(events.some((entry) => entry.event === 'fact_superseded'))

  // A supersede edge may not close a loop: Y -> X already exists, so adding
  // X -> Y through update() must be rejected before it is written.
  const cycleY = registry.add(factInput({ claim: 'Cycle fact Y' }))
  const cycleX = registry.add(factInput({ claim: 'Cycle fact X', supersedes: [cycleY.factId] }))
  assert.throws(
    () => registry.update(cycleY.factId, { supersedes: [cycleX.factId] }),
    /cycle/,
  )
})

check('registry snapshot is sorted and counts every status/type deterministically', () => {
  const { registry } = newRegistry('registry-snapshot')
  const first = registry.add(factInput({ claim: 'snapshot claim one' }))
  registry.add(factInput({ claim: 'snapshot claim two', type: 'decision' }))
  registry.invalidate(first.factId, { reason: 'snapshot invalidation' })
  const snapshot = registry.snapshot()
  assert.equal(snapshot.schema, 'dsh-hindsight-tuner/fact-registry@1')
  assert.deepEqual(Object.keys(snapshot.facts), Object.keys(snapshot.facts).slice().sort())
  assert.equal(snapshot.counts.total, 2)
  assert.equal(snapshot.counts.byStatus.invalidated, 1)
  assert.equal(snapshot.counts.byStatus.candidate, 1)
  assert.equal(snapshot.counts.byStatus.verified, 0)
  assert.equal(Object.keys(snapshot.counts.byStatus).length, FACT_STATUSES.length)
  assert.equal(Object.keys(snapshot.counts.byType).length, FACT_TYPES.length)
})

// ---------------------------------------------------------------------------
// Promotion
// ---------------------------------------------------------------------------

check('per-type policy table matches the documented evidence kinds', () => {
  assert.deepEqual([...PROMOTION_POLICY.preference], ['user-confirmation'])
  assert.deepEqual([...PROMOTION_POLICY.convention], ['config-value', 'source-code', 'git-diff'])
  assert.deepEqual([...PROMOTION_POLICY['architecture-fact']], ['source-code', 'git-diff'])
  assert.deepEqual([...PROMOTION_POLICY.experience], ['test-result', 'runtime-trace'])
  assert.deepEqual([...PROMOTION_POLICY.procedure], ['config-value', 'source-code', 'test-result'])
  assert.deepEqual([...PROMOTION_POLICY.decision], ['git-diff', 'formal-proof', 'user-confirmation'])
  assert.deepEqual([...PROMOTION_POLICY.hypothesis], [])
  assert.equal(evaluatePromotion({ type: 'hypothesis', evidenceRefs: [] }, {}).status, 'unverified')
})

await checkAsync('promotion: complete passing evidence verifies and is idempotent', async () => {
  const { registry, events } = newRegistry('promotion-pass')
  const record = registry.add(factInput())
  const validators = fakeValidators(['pass'])
  const decision = await registry.promote(record.factId, { validators, context: { cwd: ROOT } })
  assert.equal(decision.applied, true)
  assert.equal(decision.status, 'verified')
  assert.equal(decision.coverage.percent, 100)
  assert.equal(decision.fact.status, 'verified')
  assert.equal(decision.fact.revision, 2)
  assert.match(decision.fact.verifiedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(decision.fact.verificationMethod, /evidence-policy|fact-promotion/)
  assert.match(decision.fact.verificationMethod, /validators=fake/)
  assert.ok(events.some((entry) => entry.event === 'fact_promoted' && entry.payload.status === 'verified'))

  const repeat = await registry.promote(record.factId, { validators })
  assert.equal(repeat.applied, false, 'an unchanged decision does not bump the revision')
  assert.equal(registry.get(record.factId).revision, 2)
})

await checkAsync('promotion: unknown or missing evidence blocks with precise reasons', async () => {
  const { registry } = newRegistry('promotion-unknown')
  const record = registry.add(factInput({
    evidenceRefs: [
      { type: 'source-code', uri: 'lib/a.js', contentHash: 'a'.repeat(64) },
      { type: 'git-diff', uri: 'lib/b.js', commitSha: 'abcdef1' },
    ],
  }))
  const unknown = await registry.promote(record.factId, {
    validators: fakeValidators(['pass', 'unknown'], {
      extraCoverage: { unknowns: [{ index: 1, reason: 'no-validator' }] },
    }),
  })
  assert.equal(unknown.status, 'unverified')
  assert.equal(unknown.applied, true)
  assert.ok(unknown.reasons.some((reason) => /unknown/.test(reason)))
  assert.ok(unknown.reasons.some((reason) => /no-validator/.test(reason)))
  assert.ok(unknown.reasons.some((reason) => /coverage is 50%/.test(reason)))
  assert.equal(registry.get(record.factId).status, 'unverified')

  const noResults = evaluatePromotion(record, { validationResults: null })
  assert.equal(noResults.status, 'unverified')
  assert.ok(noResults.reasons.some((reason) => /no validator result/.test(reason)))
  assert.equal(noResults.coverage.percent, 0)
})

await checkAsync('promotion: any failed evidence quarantines the fact', async () => {
  const { registry } = newRegistry('promotion-fail')
  const record = registry.add(factInput({
    evidenceRefs: [
      { type: 'source-code', uri: 'lib/ok.js', contentHash: 'a'.repeat(64) },
      { type: 'git-diff', uri: 'lib/bad.js', commitSha: 'abcdef1' },
    ],
  }))
  const decision = await registry.promote(record.factId, {
    validators: fakeValidators(['pass', 'fail'], { validatorId: 'git' }),
  })
  assert.equal(decision.status, 'quarantined')
  assert.equal(decision.fact.status, 'quarantined')
  assert.ok(decision.reasons.some((reason) => /did not pass/.test(reason)))
  assert.ok(decision.reasons.some((reason) => /failed validation via git/.test(reason)))
})

await checkAsync('promotion: hypotheses are never auto-promoted, even with all evidence passing', async () => {
  const { registry } = newRegistry('promotion-hypothesis')
  const record = registry.add(factInput({
    type: 'hypothesis',
    claim: 'Maybe the registry should compact itself after 500 facts',
    evidenceRefs: [{ type: 'git-diff', uri: 'lib/facts/store.js', commitSha: 'abcdef1' }],
  }))
  const decision = await registry.promote(record.factId, { validators: fakeValidators(['pass']) })
  assert.equal(decision.status, 'unverified')
  assert.ok(decision.reasons.some((reason) => /never auto-promoted/.test(reason)))
  assert.equal(registry.get(record.factId).status, 'unverified')
})

await checkAsync('promotion: a type policy that is not satisfied blocks verification', async () => {
  const { registry } = newRegistry('promotion-policy')
  const preference = registry.add(factInput({
    type: 'preference',
    claim: 'The user prefers JSDoc on every exported function',
    evidenceRefs: [{ type: 'source-code', uri: 'lib/a.js', contentHash: 'a'.repeat(64) }],
  }))
  const decision = await registry.promote(preference.factId, { validators: fakeValidators(['pass']) })
  assert.equal(decision.status, 'unverified')
  assert.deepEqual(decision.requiredEvidence, ['user-confirmation'])
  assert.ok(decision.reasons.some((reason) => /requires passing evidence of type: user-confirmation/.test(reason)))
})

await checkAsync('promotion: a self-asserted evidence result cannot verify a fact', async () => {
  const input = normalizeFactInput(factInput({
    evidenceRefs: [{ type: 'source-code', uri: 'lib/a.js', contentHash: 'a'.repeat(64), result: 'pass' }],
  }))
  const record = createFactRecord(input, { factId: factIdFor(input), now: new Date().toISOString() })
  const decision = evaluatePromotion(record, {})
  assert.equal(decision.status, 'unverified', 'stored result:"pass" is not validator output')
  assert.ok(decision.reasons.some((reason) => /no validator result/.test(reason)))
})

await checkAsync('promotion: a throwing validator registry can never promote a fact', async () => {
  const { registry } = newRegistry('promotion-throws')
  const record = registry.add(factInput())
  const decision = await registry.promote(record.factId, {
    validators: {
      validateAll: async () => {
        throw new Error('git exploded')
      },
    },
  })
  assert.equal(decision.status, 'unverified')
  assert.ok(decision.reasons.some((reason) => /git exploded/.test(reason)))
  assert.equal(registry.get(record.factId).status, 'unverified')
  await assert.rejects(
    async () => registry.promote(record.factId, {}),
    FactValidationError,
  )
})

await checkAsync('promotion: terminal facts are not re-promoted', async () => {
  const { registry } = newRegistry('promotion-terminal')
  const record = registry.add(factInput())
  registry.invalidate(record.factId, { reason: 'no longer true' })
  const decision = await registry.promote(record.factId, { validators: fakeValidators(['pass']) })
  assert.equal(decision.applied, false)
  assert.equal(decision.status, 'invalidated')
  assert.ok(decision.reasons.some((reason) => /terminal/.test(reason)))
})

// ---------------------------------------------------------------------------
// Version-aware invalidation
// ---------------------------------------------------------------------------

check('resolveEvidencePath rejects absolute, escaping and non-path uris', () => {
  assert.equal(resolveEvidencePath('lib/facts/model.js', ROOT).ok, true)
  assert.equal(resolveEvidencePath('./lib/facts/model.js', ROOT).relative, 'lib/facts/model.js')
  assert.equal(resolveEvidencePath('/etc/passwd', ROOT).ok, false)
  assert.equal(resolveEvidencePath('../../etc/passwd', ROOT).ok, false)
  assert.equal(resolveEvidencePath('user:confirmed', ROOT).ok, false)
  assert.equal(resolveEvidencePath('', ROOT).ok, false)
  assert.equal(resolveEvidencePath(42, ROOT).ok, false)
})

check('invalidation: expiresAt is checked before any Git access', () => {
  const fact = makeRecord({
    claim: 'Expiring convention claim',
    evidenceRefs: [{ type: 'git-diff', uri: 'lib/a.js', commitSha: 'a'.repeat(40) }],
    validity: { expiresAt: Date.now() - 60_000 },
  })
  const report = evaluateValidity([fact], { cwd: join(scratch, 'definitely-not-a-repo') })
  assert.equal(report.results[0].status, 'expired')
  assert.equal(report.counts.expired, 1)
  assert.equal(report.counts.unknown, 0)
})

check('invalidation: no version-checkable evidence is unknown, never valid', () => {
  const fact = makeRecord({
    claim: 'User preference confirmed in conversation',
    evidenceRefs: [{ type: 'user-confirmation', uri: 'user:confirmed' }],
  })
  const report = evaluateValidity([fact], { cwd: join(scratch, 'no-repo-here') })
  assert.equal(report.results[0].status, 'unknown')
  assert.ok(report.results[0].reasons.some((reason) => /no version-checkable evidence/.test(reason)))
  assert.equal(report.coverage.noVersionEvidenceFacts, 1)
})

check('invalidation: injected no-Git I/O yields unknown rather than silently valid', () => {
  const fact = makeRecord({
    claim: 'Commit-backed claim with unavailable Git',
    evidenceRefs: [{ type: 'git-diff', uri: 'lib/a.js', commitSha: 'b'.repeat(40) }],
  })
  const report = evaluateValidity([fact], {
    cwd: scratch,
    headSha: 'c'.repeat(40),
    isAncestor: () => null,
    changedPaths: () => null,
  })
  assert.equal(report.results[0].status, 'unknown')
  assert.ok(report.results[0].reasons.some((reason) => /ancestry could not be checked/.test(reason)))
  assert.equal(report.coverage.checkedFacts, 1)

  const invalidated = evaluateValidity([fact], {
    cwd: scratch,
    headSha: 'c'.repeat(40),
    isAncestor: () => false,
  })
  assert.equal(invalidated.results[0].status, 'invalidated')
  assert.ok(invalidated.results[0].reasons.some((reason) => /not an ancestor/.test(reason)))
})

check('invalidation: outside-repository paths and missing Git HEAD are unknown', () => {
  const escaping = makeRecord({
    claim: 'Escaping path claim',
    evidenceRefs: [{ type: 'source-code', uri: '../../etc/passwd', contentHash: 'a'.repeat(64) }],
  })
  const escapingReport = evaluateValidity([escaping], { cwd: scratch, headSha: null })
  assert.equal(escapingReport.results[0].status, 'unknown')
  assert.ok(escapingReport.results[0].reasons.some((reason) => /escapes the repository/.test(reason)))

  const commitFact = makeRecord({
    claim: 'Commit evidence without a Git repository',
    evidenceRefs: [{ type: 'git-diff', uri: 'lib/a.js', commitSha: 'd'.repeat(40) }],
  })
  const noGit = evaluateValidity([commitFact], { cwd: join(scratch, 'not-a-repo') })
  assert.equal(noGit.results[0].status, 'unknown')
  assert.equal(noGit.gitAvailable, false)
  assert.ok(noGit.results[0].reasons.some((reason) => /Git HEAD is unavailable/.test(reason)))
})

check('invalidation: deterministic fact-id order for a whole batch', () => {
  const later = makeRecord({ claim: 'Ordering fact B' })
  const earlier = makeRecord({ claim: 'Ordering fact A' })
  const report = evaluateValidity([later, earlier], { cwd: scratch, headSha: null })
  const ids = report.results.map((result) => result.factId)
  assert.deepEqual(ids, ids.slice().sort())
  assert.equal(report.results.length, 2)
  assert.equal(report.checkedAt, new Date(Date.parse(report.checkedAt)).toISOString())
})

check('invalidation: content-hash-only evidence is verified by filesystem, no Git needed', () => {
  const dir = freshDir('hash-check')
  const file = join(dir, 'notes.md')
  writeFileSync(file, 'registry notes\n')
  const fact = makeRecord({
    claim: 'Content hash claim for notes',
    evidenceRefs: [{ type: 'config-value', uri: 'notes.md', contentHash: sha256('registry notes\n') }],
  })
  const valid = evaluateValidity([fact], { cwd: dir, headSha: null })
  assert.equal(valid.results[0].status, 'valid')

  writeFileSync(file, 'registry notes changed\n')
  const changed = evaluateValidity([fact], { cwd: dir, headSha: null })
  assert.equal(changed.results[0].status, 'invalidated')
  assert.ok(changed.results[0].reasons.some((reason) => /content hash mismatch/.test(reason)))

  unlinkSync(file)
  const missing = evaluateValidity([fact], { cwd: dir, headSha: null })
  assert.equal(missing.results[0].status, 'invalidated')
  assert.ok(missing.results[0].reasons.some((reason) => /missing/.test(reason)))
})

await checkAsync('invalidation: applyValidity persists expiry/manual invalidation only', async () => {
  const { registry, events } = newRegistry('apply-validity')
  const expiring = registry.add(factInput({
    claim: 'Expiring fact for batch application',
    validity: { expiresAt: Date.now() - 1000 },
  }))
  const lasting = registry.add(factInput({
    claim: 'Lasting fact with unavailable Git evidence',
    evidenceRefs: [{ type: 'git-diff', uri: 'lib/a.js', commitSha: 'e'.repeat(40) }],
  }))
  const report = evaluateValidity(registry.snapshot(), {
    cwd: join(scratch, 'not-a-repo'),
    now: Date.now(),
  })
  const applied = registry.applyValidity(report)
  assert.equal(applied.applied.length, 1)
  assert.deepEqual(applied.applied[0], { factId: expiring.factId, status: 'expired' })
  assert.ok(applied.unchanged.includes(lasting.factId))
  const invalidated = registry.get(expiring.factId)
  assert.equal(invalidated.status, 'invalidated')
  assert.ok(invalidated.verificationReasons.includes('expired'))
  assert.equal(registry.get(lasting.factId).status, 'candidate', 'unknown validity must not change status')
  assert.ok(events.some((entry) => entry.event === 'facts_validity_applied'))

  // Manual report + stale factRevision: never apply to newer evidence.
  const manual = registry.add(factInput({ claim: 'Manual invalidation target fact' }))
  const skipped = registry.applyValidity([{
    factId: manual.factId,
    status: 'invalidated',
    reasons: ['evidence vanished'],
    factRevision: manual.revision + 10,
  }])
  assert.equal(skipped.applied.length, 0)
  assert.equal(skipped.skipped.length, 1)
  assert.equal(registry.get(manual.factId).status, 'candidate')
  assert.throws(() => registry.applyValidity({ nope: true }), FactValidationError)
})

// ---------------------------------------------------------------------------
// Real Git repository invalidation
// ---------------------------------------------------------------------------

const GIT_AVAILABLE = (() => {
  try {
    const probe = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    return probe.status === 0
  } catch {
    return false
  }
})()

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function gitCommit(cwd, message) {
  git(cwd, [
    '-c', 'user.name=Fact Registry Test',
    '-c', 'user.email=facts@example.com',
    '-c', 'commit.gpgsign=false',
    'commit', '--no-verify', '-m', message,
  ])
  return git(cwd, ['rev-parse', 'HEAD'])
}

function createGitRepo(name) {
  const dir = join(scratch, 'repos', name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  git(dir, ['init'])
  const branch = git(dir, ['symbolic-ref', '--short', 'HEAD'])
  writeFileSync(join(dir, 'docs', 'architecture.md'), '# Architecture\n\nThe registry is append-only.\n')
  git(dir, ['add', '-A'])
  const baseSha = gitCommit(dir, 'base commit')
  return { dir, branch, baseSha, branchSha: git(dir, ['rev-parse', branch]) }
}

function gitFact(overrides = {}) {
  const input = normalizeFactInput({
    type: 'architecture-fact',
    claim: 'The registry is append-only',
    scope: { projectId: 'git-repo' },
    evidenceRefs: [{
      type: 'source-code',
      uri: 'docs/architecture.md',
      commitSha: 'a'.repeat(40),
      contentHash: 'b'.repeat(64),
    }],
    ...overrides,
  })
  return createFactRecord(input, { factId: factIdFor(input), now: new Date().toISOString() })
}

if (!GIT_AVAILABLE) {
  skip('Git-backed invalidation checks', 'git is not available on PATH')
} else {
  check('Git: fact evidence at the current commit verifies as valid', () => {
    const repo = createGitRepo('valid')
    const contentHash = sha256File(join(repo.dir, 'docs', 'architecture.md'))
    const fact = gitFact({
      evidenceRefs: [{
        type: 'source-code',
        uri: 'docs/architecture.md',
        commitSha: repo.baseSha,
        contentHash,
      }],
    })
    const report = evaluateValidity([fact], { cwd: repo.dir })
    assert.equal(report.gitAvailable, true)
    assert.equal(report.headSha, repo.baseSha)
    assert.equal(report.results[0].status, 'valid')
    assert.equal(report.results[0].checked, true)
  })

  check('Git: a stored contentHash that does not match the file invalidates', () => {
    const repo = createGitRepo('hash-mismatch')
    const fact = gitFact({
      claim: 'The registry uses a hash-mismatched evidence file',
      evidenceRefs: [{
        type: 'source-code',
        uri: 'docs/architecture.md',
        commitSha: repo.baseSha,
        contentHash: '0'.repeat(64),
      }],
    })
    const report = evaluateValidity([fact], { cwd: repo.dir })
    assert.equal(report.results[0].status, 'invalidated')
    assert.ok(report.results[0].reasons.some((reason) => /content hash mismatch/.test(reason)))
  })

  check('Git: a commit that is not an ancestor of HEAD invalidates', () => {
    const repo = createGitRepo('not-ancestor')
    git(repo.dir, ['checkout', '-b', 'side'])
    writeFileSync(join(repo.dir, 'docs', 'architecture.md'), '# Architecture\n\nSide branch rewrite.\n')
    git(repo.dir, ['add', '-A'])
    const sideSha = gitCommit(repo.dir, 'side commit')
    git(repo.dir, ['checkout', repo.branch])
    const fact = gitFact({
      claim: 'The side-branch architecture is current',
      evidenceRefs: [{
        type: 'git-diff',
        uri: 'docs/architecture.md',
        commitSha: sideSha,
      }],
    })
    const report = evaluateValidity([fact], { cwd: repo.dir })
    assert.equal(report.results[0].status, 'invalidated')
    assert.ok(report.results[0].reasons.some((reason) => /is not an ancestor of HEAD/.test(reason)))
  })

  check('Git: a changed and a moved evidence path both invalidate', () => {
    const repo = createGitRepo('changed-path')
    const fact = gitFact({
      claim: 'The registry is append-only (documented path)',
      evidenceRefs: [{
        type: 'source-code',
        uri: 'docs/architecture.md',
        commitSha: repo.baseSha,
      }],
    })
    writeFileSync(join(repo.dir, 'docs', 'architecture.md'), '# Architecture\n\nThe registry is append-only.\n\nEdited.\n')
    git(repo.dir, ['add', '-A'])
    const changedSha = gitCommit(repo.dir, 'edit architecture doc')
    const changed = evaluateValidity([fact], { cwd: repo.dir })
    assert.equal(changed.results[0].status, 'invalidated')
    assert.ok(changed.results[0].reasons.some((reason) => /changed between/.test(reason)))

    git(repo.dir, ['mv', 'docs/architecture.md', 'docs/MOVED.md'])
    gitCommit(repo.dir, 'move architecture doc')
    const moved = evaluateValidity([fact], { cwd: repo.dir })
    assert.equal(moved.results[0].status, 'invalidated')
    assert.ok(moved.results[0].reasons.some((reason) => /changed between/.test(reason)))
    assert.equal(moved.headSha, git(repo.dir, ['rev-parse', 'HEAD']))
    assert.equal(changedSha.length, 40)
  })

  check('Git: registry facts invalidate end-to-end against the temporary repository', () => {
    const repo = createGitRepo('registry-e2e')
    const { registry } = newRegistry('registry-e2e')
    const fact = registry.add({
      type: 'architecture-fact',
      claim: 'The registry lives in docs/architecture.md',
      scope: { projectId: 'git-repo' },
      evidenceRefs: [{
        type: 'source-code',
        uri: 'docs/architecture.md',
        commitSha: repo.baseSha,
        contentHash: sha256File(join(repo.dir, 'docs', 'architecture.md')),
      }],
    })
    const validReport = evaluateValidity(registry.snapshot(), { cwd: repo.dir })
    const validApplied = registry.applyValidity(validReport)
    assert.equal(validApplied.applied.length, 0)
    assert.equal(registry.get(fact.factId).status, 'candidate')

    writeFileSync(join(repo.dir, 'docs', 'architecture.md'), '# Architecture\n\nRewritten.\n')
    git(repo.dir, ['add', '-A'])
    gitCommit(repo.dir, 'rewrite architecture doc')
    const driftedReport = evaluateValidity(registry.snapshot(), { cwd: repo.dir })
    assert.equal(driftedReport.results[0].status, 'invalidated')
    const driftedApplied = registry.applyValidity(driftedReport)
    assert.equal(driftedApplied.applied.length, 1)
    assert.equal(registry.get(fact.factId).status, 'invalidated')
    assert.ok(registry.get(fact.factId).verificationReasons.some((reason) => /changed/.test(reason)))
  })

  check('Git: evaluateValidity validates HEAD facts without git CLI on PATH and honours injected execGit', () => {
    const repo = createGitRepo('pure-fs-validity')
    const hash = sha256File(join(repo.dir, 'docs', 'architecture.md'))
    const factA = gitFact({
      claim: 'Pure-FS fact A',
      evidenceRefs: [{ type: 'source-code', uri: 'docs/architecture.md', commitSha: repo.baseSha, contentHash: hash }],
    })
    const factB = gitFact({
      claim: 'Pure-FS fact B',
      evidenceRefs: [{ type: 'source-code', uri: 'docs/architecture.md', commitSha: repo.baseSha, contentHash: hash }],
    })
    const prevPath = process.env.PATH
    process.env.PATH = ''
    try {
      const report = evaluateValidity([factA, factB], { cwd: repo.dir })
      assert.equal(report.gitAvailable, true)
      assert.equal(report.headSha, repo.baseSha)
      assert.equal(report.counts.valid, 2, 'HEAD facts verify via pure-FS HEAD and commit===head short-circuit with empty PATH')
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }

    const calls = []
    const injected = evaluateValidity([factA], {
      cwd: repo.dir,
      execGit: (_dir, args) => {
        calls.push(args.join(' '))
        if (args[0] === 'rev-parse') return { ok: true, code: 0, stdout: `${repo.baseSha}\n`, stderr: '' }
        if (args[0] === 'merge-base') return { ok: true, code: 0, stdout: '', stderr: '' }
        return { ok: false, code: 1, stdout: '', stderr: '' }
      },
    })
    assert.equal(injected.counts.valid, 1)
    assert.ok(calls.some((cmd) => cmd.startsWith('rev-parse HEAD')), 'injected execGit still receives rev-parse HEAD')
    assert.ok(calls.some((cmd) => cmd.startsWith('merge-base --is-ancestor')), 'injected execGit still receives merge-base')
  })

  check('Git: evaluateValidity evaluates historical commits, renames and side branches without git CLI on PATH', () => {
    const repo = createGitRepo('pure-fs-historical-validity')
    const unchangedPath = join(repo.dir, 'docs', 'unchanged.md')
    const editedPath = join(repo.dir, 'docs', 'edited.md')
    const oldRenamedPath = join(repo.dir, 'docs', 'old-name.md')
    writeFileSync(unchangedPath, 'unchanged body\n')
    writeFileSync(editedPath, 'original body\n')
    writeFileSync(oldRenamedPath, 'rename body\n')
    git(repo.dir, ['add', '-A'])
    const c1 = gitCommit(repo.dir, 'c1 baseline')
    const hashUnchanged = sha256File(unchangedPath)
    const hashEdited = sha256File(editedPath)
    const hashOldRenamed = sha256File(oldRenamedPath)

    // Side branch commit (not an ancestor of main)
    git(repo.dir, ['checkout', '-b', 'side-only'])
    writeFileSync(join(repo.dir, 'docs', 'side.md'), 'side commit\n')
    git(repo.dir, ['add', '-A'])
    const cSide = gitCommit(repo.dir, 'side commit')
    const hashSide = sha256File(join(repo.dir, 'docs', 'side.md'))

    // Back on main: modify edited.md, rename old-name.md -> new-name.md, leave unchanged.md intact
    git(repo.dir, ['checkout', repo.branch])
    writeFileSync(editedPath, 'modified body\n')
    git(repo.dir, ['mv', 'docs/old-name.md', 'docs/new-name.md'])
    git(repo.dir, ['add', '-A'])
    const c2 = gitCommit(repo.dir, 'c2 edit and rename')

    const validFact = gitFact({
      claim: 'Historical unchanged file remains valid',
      evidenceRefs: [{ type: 'source-code', uri: 'docs/unchanged.md', commitSha: c1, contentHash: hashUnchanged }],
    })
    const editedFact = gitFact({
      claim: 'Historical edited file invalidates via path diff',
      evidenceRefs: [{ type: 'source-code', uri: 'docs/edited.md', commitSha: c1, contentHash: hashEdited }],
    })
    const renamedFact = gitFact({
      claim: 'Historical renamed file invalidates via tree diff',
      evidenceRefs: [{ type: 'source-code', uri: 'docs/old-name.md', commitSha: c1, contentHash: hashOldRenamed }],
    })
    const sideFact = gitFact({
      claim: 'Non-ancestor side branch commit invalidates',
      evidenceRefs: [{ type: 'source-code', uri: 'docs/side.md', commitSha: cSide, contentHash: hashSide }],
    })

    const expected = evaluateValidity([validFact, editedFact, renamedFact, sideFact], { cwd: repo.dir })
    const prevPath = process.env.PATH
    process.env.PATH = ''
    let pureFs
    try {
      pureFs = evaluateValidity([validFact, editedFact, renamedFact, sideFact], { cwd: repo.dir })
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }

    assert.equal(pureFs.headSha, c2)
    assert.deepEqual(pureFs.counts, { total: 4, valid: 1, invalidated: 3, expired: 0, unknown: 0 })
    const byId = new Map(pureFs.results.map((r) => [r.factId, r]))
    assert.equal(byId.get(validFact.factId).status, 'valid')
    assert.equal(byId.get(editedFact.factId).status, 'invalidated')
    assert.ok(byId.get(editedFact.factId).reasons.some((r) => /changed between/.test(r)))
    assert.equal(byId.get(renamedFact.factId).status, 'invalidated')
    assert.ok(byId.get(renamedFact.factId).reasons.some((r) => /changed between/.test(r)))
    assert.equal(byId.get(sideFact.factId).status, 'invalidated')
    assert.ok(byId.get(sideFact.factId).reasons.some((r) => /not an ancestor/.test(r)))
    assert.deepEqual(pureFs.counts, expected.counts)
    assert.deepEqual(pureFs.results, expected.results)
  })
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${checks} checks passed${skipped.length > 0 ? `, ${skipped.length} skipped` : ''}`)

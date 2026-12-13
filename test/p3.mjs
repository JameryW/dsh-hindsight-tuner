#!/usr/bin/env node
/**
 * P3 oracle-fact protocol harness regression test (v0.32.0).
 *
 * What this pins:
 *
 * - `loadOracleFacts()`: strict `p3-oracle-facts@1` schema — unknown keys,
 *   bad schema tag, evidence-ref shape, hash/commit formats, the 500-fact,
 *   8-ref and 2 MiB bounds rejected with precise paths; valid facts normalized.
 * - `verifyOracleFacts()`: an isolated temp fact registry where a
 *   preference+user-confirmation verifies, an architecture fact with only a
 *   confirmation stays unverified (policy not met), a source-code ref with a
 *   bad content hash quarantines, a repeated claim is reported as duplicate and
 *   a registry-invalid direct input counts as invalid; results/reasons and the
 *   returned report data are claim-free.
 * - `runP3Protocol()`: no seed without `--seed-bank` (zero HTTP), verified-only
 *   seeding with the P3 tags and `[[fact:<id>]]` anchors through an injected
 *   retain, dry-run planning with zero HTTP, seed failures surfaced in the
 *   report, multi-project refusal unless explicitly allowed, and loopback-only
 *   api URLs.
 * - Post-seed read-back (`eval/seed-verify.mjs` + `runP3Protocol`): bounded
 *   listing across pages, retries with injectable sleep, found/missing counts,
 *   duplicate/empty expected ids, list failures as values; a seed only reports
 *   `seed.ok:true` when every published id is listable, otherwise
 *   `seed.ok:false` + `seed-not-verified` caveat; dry runs and
 *   `--no-verify-seed` skip verification (`seed.verify:null`); verified and raw
 *   modes both verify; output stays claim-free.
 * - Raw A5 mode (`--mode raw`): plain-markdown documents from the same oracle
 *   with no `[[fact:` anchors and no fact-seed marker (forged anchors in
 *   claim/URI are defanged), deterministic `rawdoc-<factId>` ids, the fixed
 *   `source:raw-facts,p3-a5,harness:eval` tags, no fact registry created, a
 *   `synthetic-raw-baseline` report caveat, dry-run planning, seed failures and
 *   the same multi-project refusal policy.
 * - The CLI: `--help`, end-to-end `--out --dry-run --seed-bank` in both modes,
 *   a real raw seed through retainMemories against a local mock server, refusal
 *   exit codes for an invalid oracle / non-repository / unknown mode / seed
 *   failure / multi-project seed, and a claim-free report (no claim text,
 *   evidence URI, anchor or token).
 *
 * Everything runs offline: a throwaway git repository, scratch fact dirs, and a
 * local `node:http` 500 server for the one real-transport seed-failure path.
 * The real user home/registry is never touched. Zero dependencies. Run:
 * `node test/p3.mjs`.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const HERE = import.meta.dirname
const ROOT = resolve(HERE, '..')
const CLI = join(ROOT, 'eval', 'p3.mjs')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-p3-'))

const ENV_KEYS = [
  'DSH_HOME',
  'HINDSIGHT_TUNER_FACT_DIR',
  'HINDSIGHT_API_URL',
  'HINDSIGHT_API_TOKEN',
  'HINDSIGHT_BANK_ID',
  'HINDSIGHT_DISABLED',
]
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
process.env.DSH_HOME = join(scratch, 'dsh-home')
process.env.HINDSIGHT_TUNER_FACT_DIR = join(scratch, 'default-fact-dir')
delete process.env.HINDSIGHT_API_URL
delete process.env.HINDSIGHT_API_TOKEN
delete process.env.HINDSIGHT_BANK_ID
delete process.env.HINDSIGHT_DISABLED

const {
  DEFAULT_API_URL,
  MAX_ORACLE_EVIDENCE_REFS,
  MAX_ORACLE_FACTS,
  MAX_ORACLE_FILE_BYTES,
  P3_CAVEATS,
  P3_ORACLE_SCHEMA,
  P3_RAW_CAVEATS,
  P3_RAW_SEED_TAGS,
  P3_REPORT_SCHEMA,
  RAW_DOCUMENT_ID_PREFIX,
  buildRawDocuments,
  formatP3Report,
  loadOracleFacts,
  renderRawFactDocument,
  runP3Protocol,
  verifyOracleFacts,
} = await import('../eval/p3.mjs')
const { factIdFor } = await import('../lib/facts/index.js')
const {
  SEED_VERIFY_SCHEMA,
  verifySeededDocuments,
} = await import('../eval/seed-verify.mjs')

process.on('exit', () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(scratch, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

const ARCH_TEXT = '# Architecture\n\nThe registry appends facts; it never rewrites history.\n'
const ARCH_PATH = 'docs/architecture.md'

/** Throwaway git repository whose docs/architecture.md is committed. */
function makeRepo() {
  const dir = join(scratch, 'repo')
  mkdirSync(join(dir, 'docs'), { recursive: true })
  git(dir, ['init'])
  git(dir, ['config', 'user.email', 'p3@example.invalid'])
  git(dir, ['config', 'user.name', 'P3 Test'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(dir, 'docs', 'architecture.md'), ARCH_TEXT, 'utf8')
  git(dir, ['add', '-A'])
  git(dir, ['-c', 'user.name=P3 Test', '-c', 'user.email=p3@example.invalid', 'commit', '--no-verify', '-m', 'docs'])
  return { dir, head: git(dir, ['rev-parse', 'HEAD']), contentHash: sha256(ARCH_TEXT) }
}

const repo = makeRepo()

function preferenceFact(overrides = {}) {
  return {
    type: 'preference',
    claim: 'The team prefers ESM-only modules',
    scope: { projectId: 'p3-demo' },
    evidenceRefs: [{ type: 'user-confirmation', uri: 'user:confirmed' }],
    ...overrides,
  }
}

function oracleDocument(facts) {
  return { schema: P3_ORACLE_SCHEMA, facts }
}

function writeOracle(name, facts) {
  const file = join(scratch, 'oracles', `${name}.json`)
  mkdirSync(join(scratch, 'oracles'), { recursive: true })
  writeFileSync(file, `${JSON.stringify(oracleDocument(facts), null, 2)}\n`, 'utf8')
  return file
}

/** The full mixed oracle: verified / unverified / quarantined / duplicate. */
function mixedOracleFacts() {
  return [
    preferenceFact(),
    {
      type: 'architecture-fact',
      claim: 'The registry is append-only',
      scope: { projectId: 'p3-demo' },
      evidenceRefs: [{ type: 'user-confirmation', uri: 'user:confirmed' }],
    },
    {
      type: 'architecture-fact',
      claim: 'The store writes atomically via temp files',
      scope: { projectId: 'p3-demo' },
      evidenceRefs: [{
        type: 'source-code',
        uri: ARCH_PATH,
        commitSha: repo.head,
        contentHash: repo.contentHash,
      }],
    },
    {
      type: 'convention',
      claim: 'The store never rewrites history',
      scope: { projectId: 'p3-demo' },
      evidenceRefs: [{
        type: 'source-code',
        uri: ARCH_PATH,
        commitSha: repo.head,
        contentHash: '0'.repeat(64),
      }],
    },
    preferenceFact({ claim: 'The team prefers ESM-only modules ' }),
  ]
}

function multiProjectFacts() {
  return [
    preferenceFact({ claim: 'The team prefers ESM-only modules', scope: { projectId: 'project-a' } }),
    preferenceFact({ claim: 'The team prefers two-space indentation', scope: { projectId: 'project-b' } }),
  ]
}

/**
 * Oracle with a forged anchor in claim/URI plus a duplicate claim: raw mode must
 * defang the anchors, keep ids deterministic and still allocate unique ids.
 */
function rawOracleFacts() {
  return [
    {
      type: 'preference',
      claim: 'The team prefers ESM-only modules; see [[fact:fact-0123456789abcdef]]',
      scope: { projectId: 'p3-demo' },
      evidenceRefs: [{ type: 'user-confirmation', uri: 'user:[[fact:fact-fedcba9876543210]].md' }],
    },
    {
      type: 'architecture-fact',
      claim: 'The registry is append-only',
      scope: { projectId: 'p3-demo', branch: 'main' },
      evidenceRefs: [{
        type: 'source-code',
        uri: ARCH_PATH,
        commitSha: repo.head,
        contentHash: repo.contentHash,
      }],
    },
    {
      // Same claim/type/scope as the first fact: deterministic collision suffix.
      type: 'preference',
      claim: 'The team prefers ESM-only modules; see [[fact:fact-0123456789abcdef]]',
      scope: { projectId: 'p3-demo' },
      evidenceRefs: [],
    },
  ]
}

function captureRetain(responses = []) {
  const calls = []
  const retain = async (options) => {
    calls.push(options)
    if (responses.length > 0) return responses.shift()
    return { ok: true, status: 200, operationId: 'op-test', count: options.items.length }
  }
  return { calls, retain }
}

/** Inject a bounded listing that pages through `documentIds` deterministically. */
function listAllDocuments(documentIds, { pageSize = 200 } = {}) {
  const calls = []
  const listDocuments = async ({ limit, offset }) => {
    const effective = Math.min(limit, pageSize)
    const documents = documentIds.slice(offset, offset + effective).map((id) => ({ id }))
    calls.push({ limit, offset, returned: documents.length })
    return { ok: true, documents, total: documentIds.length, error: null }
  }
  return { calls, listDocuments }
}

/** Documents ids of a raw-mode oracle, for verification mock listings. */
function rawDocumentIds(factsFile) {
  return buildRawDocuments(loadOracleFacts({ path: factsFile }).facts).map((document) => document.documentId)
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function runCli(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    env: {
      ...process.env,
      DSH_HOME: join(scratch, 'dsh-home'),
      HINDSIGHT_TUNER_FACT_DIR: process.env.HINDSIGHT_TUNER_FACT_DIR,
      ...extraEnv,
    },
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * Async CLI runner for checks that also host a local mock Hindsight server:
 * `spawnSync` would block this process's event loop, so the mock server could
 * never answer the child and the seed would look like a timeout.
 */
function runCliAsync(args, extraEnv = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DSH_HOME: join(scratch, 'dsh-home'),
        HINDSIGHT_TUNER_FACT_DIR: process.env.HINDSIGHT_TUNER_FACT_DIR,
        ...extraEnv,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('close', (status) => resolveRun({ status, stdout, stderr }))
    child.on('error', (error) => resolveRun({ status: -1, stdout, stderr: String(error) }))
  })
}

// ---------------------------------------------------------------------------
// Oracle schema loading
// ---------------------------------------------------------------------------

check('loadOracleFacts loads a valid oracle and normalizes claims', () => {
  assert.equal(P3_ORACLE_SCHEMA, 'dsh-hindsight-tuner/p3-oracle-facts@1')
  assert.equal(P3_REPORT_SCHEMA, 'dsh-hindsight-tuner/p3-report@1')
  assert.equal(MAX_ORACLE_FACTS, 500)
  assert.equal(MAX_ORACLE_EVIDENCE_REFS, 8)
  assert.equal(MAX_ORACLE_FILE_BYTES, 2 * 1024 * 1024)
  const file = writeOracle('valid', [
    preferenceFact({
      claim: '  The   team prefers ESM-only modules ',
      scope: { projectId: ' p3-demo ', branch: 'main' },
    }),
  ])
  const loaded = loadOracleFacts({ path: file })
  assert.equal(loaded.ok, true, loaded.errors.join('; '))
  assert.equal(loaded.schema, P3_ORACLE_SCHEMA)
  assert.equal(loaded.facts.length, 1)
  assert.equal(loaded.facts[0].claim, 'The team prefers ESM-only modules', 'claim is canonicalized')
  assert.deepEqual(loaded.facts[0].scope, { projectId: 'p3-demo', branch: 'main' })
  assert.equal(loaded.facts[0].evidenceRefs[0].uri, 'user:confirmed')
  assert.equal(loaded.path, resolve(file))
  assert.ok(loaded.bytes > 0)
  assert.deepEqual(loaded.errors, [])
})

check('loadOracleFacts rejects schema violations with precise paths', () => {
  const cases = [
    [{ schema: 'wrong@1', facts: [preferenceFact()] }, /schema must be/],
    [{ schema: P3_ORACLE_SCHEMA, facts: [], extra: true }, /unknown field "extra"/],
    [{ schema: P3_ORACLE_SCHEMA, facts: [preferenceFact({ extra: 1 })] }, /facts\[0\] has unknown field "extra"/],
    [{ schema: P3_ORACLE_SCHEMA, facts: [preferenceFact({ scope: { projectId: 'p', nope: 'x' } })] }, /scope has unknown field "nope"/],
    [{ schema: P3_ORACLE_SCHEMA, facts: [preferenceFact({ type: 'made-up' })] }, /type must be one of/],
    [{ schema: P3_ORACLE_SCHEMA, facts: [preferenceFact({ scope: {} })] }, /scope.projectId must be a string/],
    [
      {
        schema: P3_ORACLE_SCHEMA,
        facts: [preferenceFact({ evidenceRefs: [{ type: 'user-confirmation', uri: '', nope: 1 }] })],
      },
      /evidenceRefs\[0\]/,
    ],
    [
      {
        schema: P3_ORACLE_SCHEMA,
        facts: [preferenceFact({ evidenceRefs: [{ type: 'source-code', uri: 'a.js', contentHash: 'short' }] })],
      },
      /contentHash must be a 64-character/,
    ],
  ]
  for (const [document, pattern] of cases) {
    const file = join(scratch, 'oracles', `bad-${Math.random().toString(16).slice(2)}.json`)
    writeFileSync(file, JSON.stringify(document), 'utf8')
    const loaded = loadOracleFacts({ path: file })
    assert.equal(loaded.ok, false, `expected rejection for ${JSON.stringify(document).slice(0, 80)}`)
    assert.match(loaded.errors.join('\n'), pattern)
  }
})

check('loadOracleFacts enforces fact-count, ref-count and file-size bounds', () => {
  const tooMany = Array.from({ length: MAX_ORACLE_FACTS + 1 }, (_, index) =>
    preferenceFact({ claim: `Preference number ${index}`, scope: { projectId: `p${index}` } }))
  const countFile = join(scratch, 'oracles', 'too-many.json')
  writeFileSync(countFile, JSON.stringify(oracleDocument(tooMany)), 'utf8')
  assert.match(loadOracleFacts({ path: countFile }).errors.join('\n'), /at most 500/)

  const nineRefs = preferenceFact({
    evidenceRefs: Array.from({ length: MAX_ORACLE_EVIDENCE_REFS + 1 }, () => ({
      type: 'user-confirmation',
      uri: 'user:confirmed',
    })),
  })
  const refsFile = writeOracle('too-many-refs', [nineRefs])
  assert.match(loadOracleFacts({ path: refsFile }).errors.join('\n'), /at most 8 entries/)

  const bulky = join(scratch, 'oracles', 'bulky.json')
  writeFileSync(bulky, `${JSON.stringify(oracleDocument([preferenceFact()]))}${' '.repeat(MAX_ORACLE_FILE_BYTES)}`, 'utf8')
  assert.match(loadOracleFacts({ path: bulky }).errors.join('\n'), /the limit is/)

  const missing = loadOracleFacts({ path: join(scratch, 'oracles', 'nope.json') })
  assert.equal(missing.ok, false)
  assert.match(missing.errors.join('\n'), /not readable/)
})

// ---------------------------------------------------------------------------
// Verification in the isolated registry
// ---------------------------------------------------------------------------

await checkAsync('verifyOracleFacts verifies, blocks and quarantines derived facts', async () => {
  const file = writeOracle('mixed', mixedOracleFacts())
  const loaded = loadOracleFacts({ path: file })
  assert.equal(loaded.ok, true, loaded.errors.join('; '))
  const factDir = join(scratch, 'fact-dirs', 'mixed')
  const verification = await verifyOracleFacts({ facts: loaded.facts, repo: repo.dir, factDir, now: 1_700_000_000_000 })
  assert.equal(verification.ok, true)
  assert.deepEqual(verification.counts, {
    total: 5,
    verified: 2,
    unverified: 1,
    quarantined: 1,
    invalid: 0,
    duplicate: 1,
  })
  assert.deepEqual(verification.results.map((result) => result.status), [
    'verified',
    'unverified',
    'verified',
    'quarantined',
    'duplicate',
  ])
  assert.deepEqual(verification.projectIds, ['p3-demo'])
  assert.equal(verification.headSha, repo.head)
  assert.equal(verification.claimsFreeReport, true)
  assert.equal(verification.dir, resolve(factDir))
  assert.equal(existsSync(join(factDir, 'facts.json')), true, 'the isolated registry persisted the verified facts')
  const reasons = verification.results.map((result) => result.reasons)
  assert.deepEqual(reasons[1], ['policy-not-met'], 'user-confirmation cannot satisfy the architecture policy')
  assert.deepEqual(reasons[3], ['evidence-failed'], 'a bad content hash is hard evidence against the fact')
  assert.deepEqual(reasons[4], ['duplicate-claim-in-scope'])
  for (const result of verification.results) {
    assert.ok(/^fact-[0-9a-f]{16}$/.test(result.factId ?? '') || result.factId === null)
  }
})

await checkAsync('verifyOracleFacts counts a direct registry-invalid input without failing the run', async () => {
  const facts = [
    { type: 'preference', claim: 'x'.repeat(2001), scope: { projectId: 'p-direct' }, evidenceRefs: [] },
    preferenceFact({ scope: { projectId: 'p-direct' }, evidenceRefs: [] }),
  ]
  const verification = await verifyOracleFacts({ facts, repo: repo.dir, factDir: join(scratch, 'fact-dirs', 'invalid') })
  assert.equal(verification.counts.invalid, 1)
  assert.equal(verification.counts.verified, 0, 'an empty-evidence preference is unverified, not verified')
  assert.equal(verification.counts.unverified, 1)
  assert.equal(verification.results[0].status, 'invalid')
  assert.deepEqual(verification.results[0].reasons, ['invalid-fact-input'])
  assert.deepEqual(verification.projectIds, ['p-direct'])
})

await checkAsync('verifyOracleFacts rejects a non-repository and keeps result objects claim-free', async () => {
  const plainDir = join(scratch, 'not-a-repo')
  mkdirSync(plainDir, { recursive: true })
  await assert.rejects(
    () => verifyOracleFacts({ facts: [preferenceFact()], repo: plainDir }),
    /not a git repository/,
  )
  const file = writeOracle('claim-free', mixedOracleFacts())
  const loaded = loadOracleFacts({ path: file })
  const verification = await verifyOracleFacts({ facts: loaded.facts, repo: repo.dir, factDir: join(scratch, 'fact-dirs', 'free') })
  const serialized = JSON.stringify(verification.results)
  assert.equal(serialized.includes('ESM-only'), false, 'results never carry claim text')
  assert.equal(serialized.includes(ARCH_PATH), false, 'results never carry evidence URIs')
  assert.equal(serialized.includes('user:confirmed'), false)
  for (const result of verification.results) {
    assert.deepEqual(Object.keys(result).sort(), ['factId', 'index', 'reasons', 'status'])
  }
})

// ---------------------------------------------------------------------------
// Protocol / seeding
// ---------------------------------------------------------------------------

await checkAsync('runP3Protocol without a seed bank performs no HTTP and writes a claim-free report', async () => {
  const factsFile = writeOracle('protocol-none', mixedOracleFacts())
  let retainCalls = 0
  const outPath = join(scratch, 'reports', 'none.json')
  const report = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    now: 1_700_000_000_000,
    outPath,
    retain: () => {
      retainCalls += 1
      throw new Error('retain must not be called without --seed-bank')
    },
  })
  assert.equal(retainCalls, 0, 'no seed requested means no HTTP/retain')
  assert.equal(report.schema, P3_REPORT_SCHEMA)
  assert.equal(report.generatedAt, new Date(1_700_000_000_000).toISOString())
  assert.equal(report.repo, resolve(repo.dir))
  assert.equal(report.headSha, repo.head)
  assert.deepEqual(report.facts, { total: 5, verified: 2, unverified: 1, quarantined: 1, invalid: 0, duplicate: 1 })
  assert.deepEqual(report.projectIds, ['p3-demo'])
  assert.deepEqual(report.seed, {
    requested: false,
    dryRun: false,
    bankId: null,
    ok: null,
    count: 0,
    documentIds: [],
    skipped: null,
    verify: null,
    verified: false,
    error: null,
  })
  assert.deepEqual(report.caveats, [...P3_CAVEATS])
  assert.equal(existsSync(outPath), true, '--out writes the report')
  assert.deepEqual(readJson(outPath), report, 'the file is the returned report')
})

await checkAsync('runP3Protocol seeds only verified facts with the P3 tags and anchors', async () => {
  const factsFile = writeOracle('protocol-seed', mixedOracleFacts())
  const { calls, retain } = captureRetain()
  const report = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    apiToken: 'super-secret-token',
    retain,
    now: 1_700_000_000_000,
    listDocuments: async ({ limit, offset }) => {
      const documents = calls[0].items.slice(offset, offset + limit).map((item) => ({ id: item.document_id }))
      return { ok: true, documents, total: calls[0].items.length, error: null }
    },
    sleep: async () => {},
  })
  assert.equal(report.seed.requested, true)
  assert.equal(report.seed.dryRun, false)
  assert.equal(report.seed.bankId, 'p3-bank')
  assert.equal(report.seed.ok, true)
  assert.equal(report.seed.count, 2, 'only the two verified facts are seedable')
  assert.equal(report.seed.documentIds.length, 2)
  assert.equal(calls.length, 1, 'one retain call for the seed')
  const call = calls[0]
  assert.equal(call.apiUrl, DEFAULT_API_URL)
  assert.equal(call.apiToken, 'super-secret-token')
  assert.equal(call.bankId, 'p3-bank')
  assert.equal(call.items.length, 2)
  for (const tag of ['source:fact', 'p3-oracle', 'harness:eval']) assert.ok(call.tags.includes(tag), `seed tag ${tag}`)
  const verified = (await verifyOracleFacts({
    facts: loadOracleFacts({ path: factsFile }).facts,
    repo: repo.dir,
    factDir: join(scratch, 'fact-dirs', 'expected'),
  })).results.filter((result) => result.status === 'verified')
  const verifiedIds = new Set(verified.map((result) => result.factId))
  for (const item of call.items) {
    const anchors = [...item.content.matchAll(/\[\[fact:(fact-[0-9a-f]{16})\]\]/g)].map((match) => match[1])
    assert.ok(anchors.length >= 1, 'each seeded document carries its fact anchor')
    for (const anchor of anchors) assert.ok(verifiedIds.has(anchor), `${anchor} is a verified fact`)
  }
  assert.equal(report.seed.verify.ok, true, 'the seeded documents are read back')
  assert.equal(report.seed.verify.checked, 2)
  assert.equal(report.seed.verified, true)
  assert.deepEqual(report.caveats, [...P3_CAVEATS], 'a verified seed adds no failure caveat')
  assert.match(formatP3Report(report), /seed: published 2 document\(s\) to bank p3-bank · read-back verified 2\/2/)
  assert.equal(JSON.stringify(report).includes('super-secret-token'), false, 'the token never reaches the report')
  assert.equal(JSON.stringify(report).includes('ESM-only'), false, 'the report never carries claim text')
})

await checkAsync('runP3Protocol dry run plans document ids with zero HTTP', async () => {
  const factsFile = writeOracle('protocol-dry', mixedOracleFacts())
  let retainCalls = 0
  const report = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    dryRun: true,
    retain: () => {
      retainCalls += 1
      throw new Error('dry run must not retain')
    },
    listDocuments: () => {
      throw new Error('dry run must not list documents')
    },
  })
  assert.equal(retainCalls, 0)
  assert.equal(report.seed.dryRun, true)
  assert.equal(report.seed.ok, true)
  assert.equal(report.seed.verify, null, 'a dry run verifies nothing')
  assert.equal(report.seed.verified, false)
  assert.equal(report.seed.count, 2)
  assert.equal(report.seed.documentIds.length, 2)
  assert.ok(report.seed.documentIds.every((id) => /^factdoc-fact-[0-9a-f]{16}$/.test(id)))
})

await checkAsync('runP3Protocol surfaces a seed failure in the report instead of throwing', async () => {
  const factsFile = writeOracle('protocol-fail', mixedOracleFacts())
  const report = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    retain: async () => ({ ok: false, status: 500, error: 'bank unavailable', operationId: null }),
  })
  assert.equal(report.seed.requested, true)
  assert.equal(report.seed.ok, false)
  assert.match(report.seed.error, /bank unavailable/)
  assert.equal(report.seed.count, 2, 'the planned count is still reported')
  assert.equal(report.seed.verify, null, 'a publish failure is not followed by a read-back')
  assert.equal(report.seed.verified, false)
  assert.equal(report.facts && report.facts.verified, 2)
  assert.deepEqual(report.facts, { total: 5, verified: 2, unverified: 1, quarantined: 1, invalid: 0, duplicate: 1 })
})

await checkAsync('runP3Protocol refuses a multi-project seed unless explicitly allowed', async () => {
  const factsFile = writeOracle('protocol-multi', multiProjectFacts())
  const { calls, retain } = captureRetain()
  const refused = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    retain,
  })
  assert.deepEqual(refused.projectIds, ['project-a', 'project-b'])
  assert.equal(refused.seed.ok, false)
  assert.match(refused.seed.error, /2 project scopes/)
  assert.match(refused.seed.error, /allow-multiple-projects/)
  assert.equal(calls.length, 0, 'a refused seed contacts nothing')

  const allowed = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    retain,
    allowMultipleProjects: true,
    listDocuments: async ({ limit, offset }) => {
      const documents = calls[0].items.slice(offset, offset + limit).map((item) => ({ id: item.document_id }))
      return { ok: true, documents, total: calls[0].items.length, error: null }
    },
    sleep: async () => {},
  })
  assert.equal(allowed.seed.ok, true)
  assert.equal(allowed.seed.verified, true)
  assert.equal(allowed.seed.count, 2)
  assert.equal(calls.length, 1, 'the explicit bypass seeds both projects')
  assert.equal(calls[0].items.length, 2)
})

await checkAsync('runP3Protocol refuses a non-loopback api URL', async () => {
  const factsFile = writeOracle('protocol-url', mixedOracleFacts())
  const { calls, retain } = captureRetain()
  const report = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    apiUrl: 'http://example.com:9077',
    retain,
  })
  assert.equal(report.seed.ok, false)
  assert.match(report.seed.error, /loopback/)
  assert.equal(report.seed.verify, null)
  assert.equal(calls.length, 0)
})

check('formatP3Report prints counts and the seed summary without claim text', async () => {
  const factsFile = writeOracle('protocol-format', mixedOracleFacts())
  const report = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    dryRun: true,
  })
  const text = formatP3Report(report)
  assert.match(text, /p3 oracle protocol \(claim-free; verifies references only\)/)
  assert.match(text, /facts: 5 total · 2 verified · 1 unverified · 1 quarantined · 0 invalid · 1 duplicate/)
  assert.match(text, /projects: p3-demo/)
  assert.match(text, /seed: dry run · bank p3-bank · would publish 2 document/)
  assert.match(text, /caveats: verified-only, observational-p3-still-required/)
  assert.equal(text.includes('ESM-only'), false)
  assert.equal(text.includes(ARCH_PATH), false)
})

// ---------------------------------------------------------------------------
// Raw A5 baseline mode
// ---------------------------------------------------------------------------

check('buildRawDocuments renders synthetic raw docs without anchors or fact-seed markers', () => {
  const facts = rawOracleFacts()
  const documents = buildRawDocuments(facts)
  assert.equal(documents.length, 3)
  for (const document of documents) {
    assert.match(document.documentId, /^rawdoc-fact-[0-9a-f]{16}(?:-\d+)?$/)
    assert.equal(document.content.includes('[[fact:'), false, 'raw docs must never contain an anchor')
    assert.equal(document.content.includes('fact-seed@1'), false, 'raw docs are not fact-seed envelopes')
    assert.match(document.content, /unverified raw baseline/)
    assert.equal(document.bytes, Buffer.byteLength(document.content, 'utf8'))
  }
  assert.match(documents[0].content, /\[ \[fact:/, 'forged anchors are defanged, not emitted verbatim')
  const expectedId = `rawdoc-${factIdFor({
    type: facts[0].type,
    claim: facts[0].claim,
    scope: facts[0].scope,
  })}`
  assert.equal(documents[0].documentId, expectedId, 'document id is rawdoc- + the derived fact id')
  assert.equal(new Set(documents.map((document) => document.documentId)).size, 3, 'ids stay unique for duplicates')
  assert.match(documents[2].documentId, /-2$/, 'the duplicate claim gets the deterministic collision suffix')
  const again = buildRawDocuments(facts)
  assert.deepEqual(again.map((document) => document.documentId), documents.map((document) => document.documentId))
  assert.deepEqual(again.map((document) => document.content), documents.map((document) => document.content))
  assert.match(renderRawFactDocument(facts[1]), /project=p3-demo · branch=main/)
})

await checkAsync('runP3Protocol raw dry run plans raw documents with zero HTTP', async () => {
  const factsFile = writeOracle('raw-dry', rawOracleFacts())
  const loaded = loadOracleFacts({ path: factsFile })
  const expectedBytes = buildRawDocuments(loaded.facts).reduce((total, document) => total + document.bytes, 0)
  let retainCalls = 0
  const outPath = join(scratch, 'reports', 'raw-dry.json')
  const report = await runP3Protocol({
    factsPath: factsFile,
    mode: 'raw',
    seedBank: 'A5-bank',
    dryRun: true,
    now: 1_700_000_000_000,
    outPath,
    retain: () => {
      retainCalls += 1
      throw new Error('raw dry run must not retain')
    },
  })
  assert.equal(retainCalls, 0)
  assert.equal(report.schema, P3_REPORT_SCHEMA)
  assert.equal(report.mode, 'raw')
  assert.equal(report.repo, null)
  assert.equal(report.headSha, null)
  assert.equal(report.facts, null, 'raw mode never fabricates verification counts')
  assert.equal(report.raw.total, 3)
  assert.equal(report.raw.documentIds.length, 3)
  assert.equal(report.raw.bytes, expectedBytes)
  assert.deepEqual(report.projectIds, ['p3-demo'])
  assert.deepEqual(report.caveats, [...P3_RAW_CAVEATS])
  assert.equal(report.seed.requested, true)
  assert.equal(report.seed.dryRun, true)
  assert.equal(report.seed.ok, true)
  assert.equal(report.seed.count, 3)
  assert.deepEqual(report.seed.documentIds, report.raw.documentIds)
  assert.equal(existsSync(outPath), true)
  assert.deepEqual(readJson(outPath), report)
  const repeated = await runP3Protocol({ factsPath: factsFile, mode: 'raw', seedBank: 'A5-bank', dryRun: true })
  assert.deepEqual(repeated.raw.documentIds, report.raw.documentIds, 'raw ids are deterministic across runs')
})

await checkAsync('raw mode seeds one retain batch with the fixed A5 tags and no anchors', async () => {
  const factsFile = writeOracle('raw-seed', rawOracleFacts())
  const { calls, retain } = captureRetain()
  const listing = listAllDocuments(rawDocumentIds(factsFile))
  const report = await runP3Protocol({
    factsPath: factsFile,
    mode: 'raw',
    seedBank: 'A5-bank',
    apiToken: 'raw-secret-token',
    retain,
    listDocuments: listing.listDocuments,
    sleep: async () => {},
  })
  assert.equal(calls.length, 1, 'one batch retain call')
  const call = calls[0]
  assert.equal(call.async, true)
  assert.equal(call.apiUrl, DEFAULT_API_URL)
  assert.equal(call.apiToken, 'raw-secret-token')
  assert.equal(call.bankId, 'A5-bank')
  assert.deepEqual(call.tags, [...P3_RAW_SEED_TAGS], 'tags are the fixed A5 allow-list')
  assert.equal(call.items.length, 3)
  assert.deepEqual(call.items.map((item) => item.document_id), report.raw.documentIds)
  for (const item of call.items) {
    assert.equal(item.content.includes('[[fact:'), false)
    assert.equal(item.content.includes('fact-seed@1'), false)
  }
  assert.equal(report.seed.ok, true)
  assert.equal(report.seed.count, 3)
  assert.equal(report.seed.verified, true)
  assert.equal(report.seed.verify.ok, true)
  assert.equal(report.seed.verify.found, 3)
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes('ESM-only'), false)
  assert.equal(serialized.includes(ARCH_PATH), false)
  assert.equal(serialized.includes('raw-secret-token'), false)
  assert.equal(serialized.includes('[[fact:'), false, 'the report never contains an anchor')
})

await checkAsync('raw seed failure is returned in the report', async () => {
  const factsFile = writeOracle('raw-fail', rawOracleFacts())
  const report = await runP3Protocol({
    factsPath: factsFile,
    mode: 'raw',
    seedBank: 'A5-bank',
    retain: async () => ({ ok: false, status: 500, error: 'bank unavailable' }),
  })
  assert.equal(report.seed.requested, true)
  assert.equal(report.seed.ok, false)
  assert.match(report.seed.error, /bank unavailable/)
  assert.equal(report.seed.count, 3, 'planned raw documents are still reported on failure')
  assert.equal(report.raw.total, 3)
})

await checkAsync('raw mode without a seed bank performs no HTTP and never creates a fact registry', async () => {
  const factsFile = writeOracle('raw-none', rawOracleFacts())
  const factDir = join(scratch, 'fact-dirs', 'raw-should-not-exist')
  let retainCalls = 0
  const report = await runP3Protocol({
    factsPath: factsFile,
    mode: 'raw',
    factDir,
    retain: () => {
      retainCalls += 1
    },
  })
  assert.equal(retainCalls, 0)
  assert.equal(report.seed.requested, false)
  assert.equal(report.seed.ok, null)
  assert.equal(existsSync(factDir), false, 'raw mode does not build a temp fact registry')
  assert.equal(report.raw.total, 3)
})

await checkAsync('raw mode refuses a multi-project seed unless explicitly allowed', async () => {
  const factsFile = writeOracle('raw-multi', multiProjectFacts())
  const { calls, retain } = captureRetain()
  const refused = await runP3Protocol({ factsPath: factsFile, mode: 'raw', seedBank: 'A5-bank', retain })
  assert.deepEqual(refused.projectIds, ['project-a', 'project-b'])
  assert.equal(refused.seed.ok, false)
  assert.match(refused.seed.error, /2 project scopes/)
  assert.match(refused.seed.error, /allow-multiple-projects/)
  assert.equal(calls.length, 0)
  const allowedListing = listAllDocuments(rawDocumentIds(factsFile))
  const allowed = await runP3Protocol({
    factsPath: factsFile,
    mode: 'raw',
    seedBank: 'A5-bank',
    retain,
    allowMultipleProjects: true,
    listDocuments: allowedListing.listDocuments,
    sleep: async () => {},
  })
  assert.equal(allowed.seed.ok, true)
  assert.equal(allowed.seed.verified, true)
  assert.equal(allowed.seed.count, 2)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].items.length, 2)
})

// ---------------------------------------------------------------------------
// seed read-back
// ---------------------------------------------------------------------------

await checkAsync('verifySeededDocuments finds every expected id across bounded pages', async () => {
  const docs = ['doc-a', 'doc-b', 'doc-c']
  const pagesRead = []
  const result = await verifySeededDocuments({
    documentIds: docs,
    bankId: 'p3-bank',
    pageLimit: 1,
    maxPages: 3,
    listDocuments: async ({ limit, offset }) => {
      pagesRead.push(offset)
      return { ok: true, documents: docs.slice(offset, offset + limit).map((id) => ({ id })), total: docs.length }
    },
  })
  assert.equal(result.schema, SEED_VERIFY_SCHEMA)
  assert.equal(result.ok, true)
  assert.equal(result.checked, 3)
  assert.equal(result.found, 3)
  assert.deepEqual(result.missing, [])
  assert.equal(result.attempts, 1)
  assert.equal(result.pages, 3)
  assert.deepEqual(pagesRead, [0, 1, 2])
})

await checkAsync('verifySeededDocuments retries a missing id and reports a bounded failure', async () => {
  const sleeps = []
  let listings = 0
  const result = await verifySeededDocuments({
    documentIds: ['doc-a', 'doc-b'],
    bankId: 'p3-bank',
    attempts: 3,
    sleep: async (ms) => { sleeps.push(ms) },
    listDocuments: async () => {
      listings += 1
      return { ok: true, documents: [{ id: 'doc-a' }], total: 1 }
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
  assert.equal(listings, 3, 'each attempt lists once')
  assert.deepEqual(result.missing, ['doc-b'])
  assert.deepEqual(sleeps, [300, 300], 'sleeps only between attempts')
  assert.match(result.errors.at(-1), /verification failed after 3 attempt\(s\): 1\/2/)
})

await checkAsync('verifySeededDocuments treats listing failures and thrown errors as values', async () => {
  const failed = await verifySeededDocuments({
    documentIds: ['doc-a'],
    attempts: 2,
    sleep: async () => {},
    listDocuments: async () => ({ ok: false, documents: [], total: 0, error: 'bank unavailable' }),
  })
  assert.equal(failed.ok, false)
  assert.match(failed.errors.join(' '), /bank unavailable/)
  assert.match(failed.errors.join(' '), /verification failed/)
  const thrown = await verifySeededDocuments({
    documentIds: ['doc-a'],
    attempts: 1,
    sleep: async () => {},
    listDocuments: async () => { throw new Error('socket closed') },
  })
  assert.equal(thrown.ok, false)
  assert.match(thrown.errors.join(' '), /socket closed/)
  const missingLister = await verifySeededDocuments({ documentIds: ['doc-a'] })
  assert.equal(missingLister.ok, false)
  assert.match(missingLister.errors[0], /listDocuments must be a function/)
})

await checkAsync('verifySeededDocuments validates/dedupes ids and treats an empty set as a no-op', async () => {
  const empty = await verifySeededDocuments({
    documentIds: [],
    listDocuments: async () => { throw new Error('must not list an empty set') },
  })
  assert.equal(empty.ok, true)
  assert.equal(empty.checked, 0)
  assert.equal(empty.attempts, 0)
  const invalid = await verifySeededDocuments({
    documentIds: ['doc-a', '', 'x'.repeat(201), 42],
    listDocuments: async () => ({ ok: true, documents: [], total: 0 }),
  })
  assert.equal(invalid.ok, false)
  assert.match(invalid.errors[0], /not valid bounded id strings/)
  let calls = 0
  const deduped = await verifySeededDocuments({
    documentIds: ['doc-a', 'doc-a'],
    listDocuments: async () => {
      calls += 1
      return { ok: true, documents: [{ id: 'doc-a' }], total: 1 }
    },
  })
  assert.equal(deduped.ok, true)
  assert.equal(deduped.checked, 1, 'duplicate ids are checked once')
  assert.equal(calls, 1)
  const badStringEntry = await verifySeededDocuments({
    documentIds: ['doc-a'],
    attempts: 1,
    listDocuments: async () => ({ ok: true, documents: ['doc-a\u0000bad', ''], total: 2 }),
  })
  assert.equal(badStringEntry.ok, false, 'string document entries are validated for control chars/empty ids')
})

await checkAsync('verifySeededDocuments never echoes content or ids outside bounds', async () => {
  const result = await verifySeededDocuments({
    documentIds: ['doc-a'],
    attempts: 1,
    listDocuments: async () => ({
      ok: true,
      documents: [{ id: 'doc-a', content: 'SECRET CLAIM', preview: 'SECRET PREVIEW', tags: ['secret'] }],
      total: 1,
    }),
  })
  assert.equal(result.ok, true)
  const serialized = JSON.stringify(result)
  assert.equal(serialized.includes('SECRET'), false)
  assert.equal(serialized.includes('preview'), false)
})

await checkAsync('runP3Protocol marks a publish unverified when read-back is missing', async () => {
  const factsFile = writeOracle('readback-missing', mixedOracleFacts())
  const { calls, retain } = captureRetain()
  const report = await runP3Protocol({
    factsPath: factsFile,
    repo: repo.dir,
    seedBank: 'p3-bank',
    retain,
    sleep: async () => {},
    listDocuments: async () => ({ ok: true, documents: [], total: 0 }),
  })
  assert.ok(report.seed.checked === undefined || report.seed.checked === null)
  assert.equal(report.seed.ok, false)
  assert.equal(report.seed.verified, false)
  assert.equal(report.seed.verify.ok, false)
  assert.equal(report.seed.verify.found, 0)
  assert.equal(report.seed.verify.attempts, 3)
  assert.match(report.seed.error, /read-back verification failed/)
  assert.ok(report.caveats.includes('seed-not-verified'))
  assert.match(formatP3Report(report), /read-back verification FAILED/)
  assert.equal(JSON.stringify(report).includes('ESM-only'), false)
  assert.equal(calls.length, 1)
})

await checkAsync('the CLI --no-verify-seed publishes without a listing and warns', async () => {
  const factsFile = writeOracle('cli-no-verify', mixedOracleFacts())
  const outPath = join(scratch, 'reports', 'cli-no-verify.json')
  const requests = []
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url })
    response.statusCode = 200
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ operation_id: 'op-no-verify' }))
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  try {
    const result = await runCliAsync([
      '--facts', factsFile,
      '--repo', repo.dir,
      '--seed-bank', 'p3-bank',
      '--api-url', `http://127.0.0.1:${port}`,
      '--no-verify-seed',
      '--out', outPath,
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(requests.length, 1, 'only the retain request is made')
    assert.equal(requests[0].method, 'POST')
    assert.match(result.stderr, /--no-verify-seed/)
    const report = readJson(outPath)
    assert.equal(report.seed.ok, true)
    assert.equal(report.seed.verify, null)
    assert.equal(report.seed.verified, false)
    assert.ok(!report.caveats.includes('seed-not-verified'))
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
})

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

check('the CLI --help prints usage and exits 0', () => {
  const result = runCli(['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Usage: node eval\/p3\.mjs --facts/)
  assert.match(result.stdout, /--seed-bank/)
  assert.match(result.stdout, /reference checks, not proof/)
})

check('the CLI verifies a dry-run seed, writes --out and warns about unverified facts', () => {
  const factsFile = writeOracle('cli-dry', mixedOracleFacts())
  const outPath = join(scratch, 'reports', 'cli.json')
  const result = runCli(['--facts', factsFile, '--repo', repo.dir, '--out', outPath, '--seed-bank', 'p3-bank', '--dry-run'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /facts: 5 total · 2 verified · 1 unverified · 1 quarantined · 0 invalid · 1 duplicate/)
  assert.match(result.stdout, /seed: dry run/)
  assert.match(result.stderr, /p3: warning: 3 fact\(s\) are not verified/)
  assert.equal(existsSync(outPath), true)
  const report = readJson(outPath)
  assert.equal(report.schema, P3_REPORT_SCHEMA)
  assert.equal(report.seed.dryRun, true)
  assert.equal(report.seed.ok, true)
  assert.equal(report.seed.count, 2)
  assert.deepEqual(report.projectIds, ['p3-demo'])
  assert.equal(JSON.stringify(report).includes('ESM-only'), false)
  assert.equal(JSON.stringify(report).includes(ARCH_PATH), false)
})

check('the CLI refuses invalid inputs with exit 1 and no report', () => {
  const badSchema = join(scratch, 'oracles', 'cli-bad.json')
  writeFileSync(badSchema, JSON.stringify({ schema: 'nope', facts: [preferenceFact()] }), 'utf8')
  const invalid = runCli(['--facts', badSchema, '--repo', repo.dir])
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /p3: invalid oracle facts:/)

  const nonRepo = runCli(['--facts', writeOracle('cli-nonrepo', [preferenceFact()]), '--repo', join(scratch, 'not-a-repo')])
  assert.equal(nonRepo.status, 1)
  assert.match(nonRepo.stderr, /not a git repository/)

  const noFacts = runCli(['--repo', repo.dir])
  assert.equal(noFacts.status, 1)
  assert.match(noFacts.stderr, /--facts <oracle\.json> is required/)

  const urlWithoutSeed = runCli(['--facts', writeOracle('cli-url', [preferenceFact()]), '--api-url', DEFAULT_API_URL])
  assert.equal(urlWithoutSeed.status, 1)
  assert.match(urlWithoutSeed.stderr, /require --seed-bank/)
})

check('the CLI refuses a multi-project seed and writes the refused report', () => {
  const factsFile = writeOracle('cli-multi', multiProjectFacts())
  const outPath = join(scratch, 'reports', 'cli-multi.json')
  const result = runCli(['--facts', factsFile, '--repo', repo.dir, '--seed-bank', 'p3-bank', '--out', outPath])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /p3: seed failed: .*project scopes/)
  assert.equal(existsSync(outPath), true, 'the refused report is still written')
  const report = readJson(outPath)
  assert.equal(report.seed.ok, false)
  assert.deepEqual(report.projectIds, ['project-a', 'project-b'])
})

await checkAsync('the CLI reports a real seed failure with exit 1', async () => {
  const factsFile = writeOracle('cli-seed-fail', mixedOracleFacts())
  const outPath = join(scratch, 'reports', 'cli-seed-fail.json')
  const server = createServer((request, response) => {
    // 400 is a non-retryable seed failure, so this check is fast and deterministic
    // (a 5xx would be retried by the HTTP client until its request timeout).
    response.statusCode = 400
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ error: 'bank unavailable' }))
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  try {
    const result = await runCliAsync([
      '--facts',
      factsFile,
      '--repo',
      repo.dir,
      '--seed-bank',
      'p3-bank',
      '--api-url',
      `http://127.0.0.1:${port}`,
      '--out',
      outPath,
    ])
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /p3: seed failed:/)
    assert.equal(existsSync(outPath), true)
    const report = readJson(outPath)
    assert.equal(report.seed.ok, false)
    assert.match(report.seed.error, /bank unavailable/)
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
})

check('the CLI renders a raw dry-run baseline, writes --out and warns it is synthetic', () => {
  const factsFile = writeOracle('cli-raw', rawOracleFacts())
  const outPath = join(scratch, 'reports', 'cli-raw.json')
  const result = runCli([
    '--facts',
    factsFile,
    '--mode',
    'raw',
    '--repo',
    repo.dir,
    '--seed-bank',
    'A5-bank',
    '--dry-run',
    '--out',
    outPath,
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /raw A5 synthetic baseline, no verification/)
  assert.match(result.stdout, /mode: raw/)
  assert.match(result.stdout, /raw: 3 document\(s\)/)
  assert.match(result.stdout, /facts: not verified/)
  assert.match(result.stdout, /caveats: synthetic-raw-baseline, observational-p3-still-required/)
  assert.match(result.stderr, /p3: warning: --repo is ignored in raw mode/)
  assert.match(result.stderr, /p3: warning: raw mode writes synthetic A5 baseline/)
  const report = readJson(outPath)
  assert.equal(report.mode, 'raw')
  assert.equal(report.facts, null)
  assert.equal(report.raw.total, 3)
  assert.equal(report.seed.dryRun, true)
  assert.equal(report.seed.count, 3)
  assert.deepEqual(report.caveats, [...P3_RAW_CAVEATS])
  assert.equal(JSON.stringify(report).includes('[[fact:'), false)
  assert.equal(JSON.stringify(report).includes('ESM-only'), false)
})

check('the CLI rejects an unknown --mode and refuses a raw multi-project seed', () => {
  const factsFile = writeOracle('cli-raw-bad', rawOracleFacts())
  const badMode = runCli(['--facts', factsFile, '--mode', 'bogus'])
  assert.equal(badMode.status, 1)
  assert.match(badMode.stderr, /--mode must be one of: verified, raw/)

  const multiFile = writeOracle('cli-raw-multi', multiProjectFacts())
  const outPath = join(scratch, 'reports', 'cli-raw-multi.json')
  const refused = runCli([
    '--facts',
    multiFile,
    '--mode',
    'raw',
    '--seed-bank',
    'A5-bank',
    '--out',
    outPath,
  ])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /p3: seed failed: .*project scopes/)
  const report = readJson(outPath)
  assert.equal(report.mode, 'raw')
  assert.equal(report.seed.ok, false)
  assert.deepEqual(report.projectIds, ['project-a', 'project-b'])
})

await checkAsync('the CLI publishes a raw A5 baseline through retainMemories', async () => {
  const factsFile = writeOracle('cli-raw-seed', rawOracleFacts())
  const outPath = join(scratch, 'reports', 'cli-raw-seed.json')
  const requests = []
  const expectedIds = rawDocumentIds(factsFile)
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url })
    response.statusCode = 200
    response.setHeader('content-type', 'application/json')
    if (request.method === 'GET' && /\/documents(?:\?|$)/.test(request.url)) {
      response.end(JSON.stringify({
        items: expectedIds.map((id) => ({ id })),
        total: expectedIds.length,
      }))
      return
    }
    response.end(JSON.stringify({ operation_id: 'op-raw-cli' }))
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  try {
    const result = await runCliAsync([
      '--facts',
      factsFile,
      '--mode',
      'raw',
      '--seed-bank',
      'A5-bank',
      '--api-url',
      `http://127.0.0.1:${port}`,
      '--out',
      outPath,
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(requests.length, 2, 'one retain request plus the read-back listing')
    assert.equal(requests[0].method, 'POST')
    assert.match(requests[0].url, /\/v1\/default\/banks\/A5-bank\/memories$/)
    assert.equal(requests[1].method, 'GET')
    assert.match(requests[1].url, /\/documents\?/)
    const report = readJson(outPath)
    assert.equal(report.mode, 'raw')
    assert.equal(report.seed.ok, true)
    assert.equal(report.seed.verified, true)
    assert.equal(report.seed.count, 3)
    assert.match(result.stderr, /p3: warning: raw mode writes synthetic A5 baseline/)
    assert.equal(JSON.stringify(report).includes('[[fact:'), false)
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
})

check('the protocol never writes to the default fact dir or user home', () => {
  assert.equal(existsSync(process.env.HINDSIGHT_TUNER_FACT_DIR), false, 'the live fact registry stays untouched')
  assert.equal(existsSync(join(process.env.DSH_HOME, 'storages')), false, 'no DSH home storage was created')
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${checks} checks passed`)

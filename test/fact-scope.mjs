#!/usr/bin/env node
/**
 * Fact seed scope-guard regression test (v0.32.0).
 *
 * The registry is shared per DSH_HOME, but a Hindsight bank belongs to one
 * project, and facts carry `scope.projectId`. The failure this pins: a user with
 * verified facts for several projects runs `hindsight_fact action="seed"` and
 * silently publishes every project's claims into the current project's bank.
 *
 * What this covers:
 *
 * - `summarizeSeedScopes()`: empty/single/multi project sets, sorted distinct
 *   ids, per-project counts, status filtering, bounded output, and no claim or
 *   evidence text in the summary.
 * - The tool guard: a multi-project registry refuses before any dry-run, seed,
 *   reconcile, HTTP call or seed-state read/write; refusal text lists at most
 *   five scope ids/counts and explains `allProjects: true`; the journal row
 *   `fact_seed_scope_refused` carries bank/multiProject/projectCount only.
 * - `allProjects: true` is the explicit bypass and proceeds; a single-project
 *   registry is unaffected; `allProjects` type is validated.
 *
 * Scratch `DSH_HOME`/`HINDSIGHT_CONFIG`/`HINDSIGHT_TUNER_FACT_DIR` only, mock
 * Hindsight on 127.0.0.1. Zero dependencies. Run: `node test/fact-scope.mjs`.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-scope-'))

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
const { FactValidationError, createFactRecord, createFileFactStore, createFactRegistry, normalizeFactInput, seedStatePath } = facts
const { summarizeSeedScopes } = await import('../lib/facts/seed.js')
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

const NOW_ISO = '2026-11-30T12:00:00.000Z'

function makeFact(claim, projectId, overrides = {}) {
  const input = normalizeFactInput({
    type: 'convention',
    claim,
    scope: { projectId },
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

const FAKE_VALIDATORS = {
  validateAll: async () => ({
    results: [{ index: 0, status: 'pass', validatorId: 'scope-test', method: 'test-method' }],
    coverage: {
      total: 1, passed: 1, failed: 0, unknown: 0,
      evidenceRefs: [{ index: 0, type: 'source-code', status: 'pass', validatorId: 'scope-test', method: 'test-method' }],
    },
    allPassed: true,
    anyFailed: false,
    unknowns: [],
  }),
}

// ---------------------------------------------------------------------------
// summarizeSeedScopes
// ---------------------------------------------------------------------------

check('scopes: empty registry summary is a zero, single-project-safe shape', () => {
  for (const source of [null, undefined, { facts: {} }, [], {}]) {
    const summary = summarizeSeedScopes(source)
    assert.deepEqual(summary.projectIds, [])
    assert.deepEqual(summary.countsByProject, {})
    assert.equal(summary.total, 0)
    assert.equal(summary.multiProject, false)
    assert.equal(summary.projectCount, 0)
    assert.equal(summary.truncated, false)
  }
})

check('scopes: one project is not multi-project and counts selected statuses only', () => {
  const records = [
    makeFact('single-project verified claim one', 'proj-a'),
    makeFact('single-project verified claim two', 'proj-a'),
    makeFact('single-project candidate claim', 'proj-a', { status: 'candidate' }),
  ]
  const summary = summarizeSeedScopes(snapshot(records))
  assert.deepEqual(summary.projectIds, ['proj-a'])
  assert.deepEqual(summary.countsByProject, { 'proj-a': 2 })
  assert.equal(summary.total, 2)
  assert.equal(summary.multiProject, false)
  assert.equal(summary.projectCount, 1)

  const withCandidates = summarizeSeedScopes(snapshot(records), { statuses: ['verified', 'candidate'] })
  assert.equal(withCandidates.total, 3)
  assert.deepEqual(withCandidates.countsByProject, { 'proj-a': 3 })
  assert.equal(withCandidates.multiProject, false)
})

check('scopes: multiple projects are sorted, counted and flagged', () => {
  const records = [
    makeFact('multi-project claim b1', 'proj-b'),
    makeFact('multi-project claim a1', 'proj-a'),
    makeFact('multi-project claim b2', 'proj-b'),
    makeFact('multi-project claim c1', 'proj-c'),
    makeFact('multi-project claim d1', 'proj-d', { status: 'unverified' }),
  ]
  const summary = summarizeSeedScopes(snapshot(records))
  assert.deepEqual(summary.projectIds, ['proj-a', 'proj-b', 'proj-c'], 'sorted distinct project ids')
  assert.deepEqual(summary.countsByProject, { 'proj-a': 1, 'proj-b': 2, 'proj-c': 1 })
  assert.equal(summary.total, 4)
  assert.equal(summary.multiProject, true)
  assert.equal(summary.projectCount, 3)
  assert.equal(summary.omittedProjects, 0)
})

check('scopes: output is bounded and never contains claims or evidence text', () => {
  const marker = 'CLAIM-MARKER-MUST-NOT-LEAK'
  const records = []
  for (let index = 0; index < 60; index += 1) {
    records.push(makeFact(`${marker} claim ${index}`, `project-${String(index).padStart(2, '0')}`))
  }
  const summary = summarizeSeedScopes(snapshot(records))
  assert.equal(summary.multiProject, true)
  assert.equal(summary.projectCount, 60)
  assert.equal(summary.projectIds.length <= 50, true, 'project id list is bounded')
  assert.equal(summary.truncated, true)
  assert.equal(summary.omittedProjects, summary.projectCount - summary.projectIds.length)
  assert.equal(Object.keys(summary.countsByProject).length, summary.projectIds.length)
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes(marker), false, 'summary carries no claim text')
  assert.equal(serialized.includes('[[fact:'), false, 'summary carries no anchors/evidence text')
})

check('scopes: accepts snapshot, map, array and single-record shapes and validates statuses', () => {
  const first = makeFact('shape claim one', 'proj-a')
  const second = makeFact('shape claim two', 'proj-b')
  const map = { [first.factId]: first, [second.factId]: second }
  const arraySummary = summarizeSeedScopes([first, second])
  assert.deepEqual(arraySummary, summarizeSeedScopes(map))
  assert.deepEqual(arraySummary, summarizeSeedScopes({ facts: map }))
  assert.equal(summarizeSeedScopes(second).total, 1)
  assert.throws(() => summarizeSeedScopes(map, { statuses: ['bogus'] }), FactValidationError)
})

// ---------------------------------------------------------------------------
// Tool guard
// ---------------------------------------------------------------------------

const requests = []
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
    requests.push({ method: req.method, pathname, body })
    if (mockMode === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"detail":"mock scope failure"}')
      return
    }
    if (req.method === 'POST' && pathname.endsWith('/memories')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ operation_id: 'op-scope-1' }))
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
  mockMode = 'ok'
}

function posts() {
  return requests.filter((request) => request.method === 'POST')
}

const journalPath = join(process.env.DSH_HOME, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')
const workspace = join(scratch, 'workspace')
mkdirSync(workspace, { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  apiUrl,
  apiToken: 'scope-test-token',
  bankId: 'scope-bank',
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

const multiStore = createFileFactStore()
const multiRegistry = createFactRegistry({ store: multiStore })
const multiFacts = [
  multiRegistry.add({
    type: 'convention',
    claim: 'CLAIM-MARKER-SCOPE project-a convention one',
    scope: { projectId: 'proj-a' },
    evidenceRefs: [{ type: 'source-code', uri: 'a.js', contentHash: 'a'.repeat(64) }],
  }),
  multiRegistry.add({
    type: 'architecture-fact',
    claim: 'CLAIM-MARKER-SCOPE project-a architecture two',
    scope: { projectId: 'proj-a' },
    evidenceRefs: [{ type: 'source-code', uri: 'b.js', contentHash: 'b'.repeat(64) }],
  }),
  multiRegistry.add({
    type: 'decision',
    claim: 'CLAIM-MARKER-SCOPE project-b decision three',
    scope: { projectId: 'proj-b' },
    evidenceRefs: [{ type: 'git-diff', uri: 'c.js', commitSha: 'abcdef1' }],
  }),
  multiRegistry.add({
    type: 'convention',
    claim: 'CLAIM-MARKER-SCOPE project-b candidate four',
    scope: { projectId: 'proj-b' },
    evidenceRefs: [],
  }),
]
for (const fact of multiFacts.slice(0, 3)) {
  // eslint-disable-next-line no-await-in-loop
  await multiRegistry.promote(fact.factId, { validators: FAKE_VALIDATORS })
}
assert.equal(multiRegistry.get(multiFacts[3].factId).status, 'candidate')

const { registerHindsightTools } = await import('../lib/memory-lane.js')
const toolList = []
registerHindsightTools({ tools: { register(definition) { toolList.push(definition) } } }, {
  allowMemoryRetain: true,
  factRegistry: true,
  observationScopes: 'shared',
})
const factTool = toolList.find((tool) => tool.name === 'hindsight_fact')
const toolExec = { agent: { session: { header: { cwd: workspace } } } }

/** A valid-looking sentinel state file; guards must neither read nor replace it. */
const sentinelStatePath = seedStatePath()
function writeSentinelState() {
  mkdirSync(dirname(sentinelStatePath), { recursive: true })
  writeFileSync(sentinelStatePath, '{"sentinel":"seed-state-must-not-be-touched"}', 'utf8')
  return readFileSync(sentinelStatePath, 'utf8')
}

await checkAsync('tool: schema exposes allProjects as an optional boolean', async () => {
  assert.ok(factTool)
  assert.equal(factTool.parameters.properties.allProjects.type, 'boolean')
  assert.equal(factTool.parameters.properties.allProjects.required, undefined)
  assert.match(factTool.parameters.properties.allProjects.description, /more than one project/)
})

await checkAsync('tool: multi-project seed dry run refuses with scope-only text and zero side effects', async () => {
  clearJournal()
  resetRequests()
  const sentinel = writeSentinelState()
  const output = await factTool.execute({ action: 'seed', dryRun: true }, toolExec)
  assert.match(output, /^Refused: verified facts span 2 project scopes/)
  assert.match(output, /proj-a: 2/)
  assert.match(output, /proj-b: 1/)
  assert.match(output, /allProjects: true/)
  assert.equal(output.includes('CLAIM-MARKER-SCOPE'), false, 'refusal text never includes claims')
  assert.equal(posts().length, 0, 'refusal performs no HTTP')
  assert.equal(readFileSync(sentinelStatePath, 'utf8'), sentinel, 'refusal does not touch the seed state')
  const rows = readJournalRows()
  const refusedRows = rows.filter((row) => row.event === 'fact_seed_scope_refused')
  assert.equal(refusedRows.length, 1)
  assert.equal(refusedRows[0].bank, 'scope-bank')
  assert.equal(refusedRows[0].multiProject, true)
  assert.equal(refusedRows[0].projectCount, 2)
  const rowText = JSON.stringify(refusedRows[0])
  assert.equal(rowText.includes('CLAIM-MARKER-SCOPE'), false)
  assert.equal(rowText.includes('proj-a'), false, 'journal row carries counts only')
  assert.equal(rows.some((row) => row.event === 'fact_seed_dry_run'), false)
})

await checkAsync('tool: reconcile mode also refuses before reading or writing seed state', async () => {
  clearJournal()
  resetRequests()
  const sentinel = writeSentinelState()
  const output = await factTool.execute({ action: 'seed', mode: 'reconcile', dryRun: true }, toolExec)
  assert.match(output, /^Refused: verified facts span 2 project scopes/)
  assert.match(output, /allProjects: true/)
  assert.equal(posts().length, 0)
  assert.equal(readFileSync(sentinelStatePath, 'utf8'), sentinel, 'reconcile refusal happens before seed-state read/write')
  const rows = readJournalRows()
  assert.equal(rows.filter((row) => row.event === 'fact_seed_scope_refused').length, 1)
  assert.equal(rows.some((row) => row.event === 'fact_seed_reconcile'), false)
})

await checkAsync('tool: allProjects must be a boolean and explicit false still refuses', async () => {
  clearJournal()
  resetRequests()
  const sentinel = writeSentinelState()
  const typed = await factTool.execute({ action: 'seed', dryRun: true, allProjects: 'yes' }, toolExec)
  assert.match(typed, /allProjects must be a boolean/)
  const explicitFalse = await factTool.execute({ action: 'seed', dryRun: true, allProjects: false }, toolExec)
  assert.match(explicitFalse, /^Refused: verified facts span 2 project scopes/)
  assert.equal(posts().length, 0)
  assert.equal(readFileSync(sentinelStatePath, 'utf8'), sentinel)
})

await checkAsync('tool: allProjects true is the explicit bypass and publishes every verified fact', async () => {
  clearJournal()
  resetRequests()
  if (existsSync(sentinelStatePath)) unlinkSync(sentinelStatePath)
  const dry = await factTool.execute({ action: 'seed', dryRun: true, allProjects: true }, toolExec)
  assert.match(dry, /fact seed dry run: would upsert 3 document\(s\)/)
  assert.equal(posts().length, 0, 'dry run with bypass still performs zero HTTP')
  assert.equal(existsSync(sentinelStatePath), false, 'dry run writes no seed state')

  resetRequests()
  const real = await factTool.execute({ action: 'seed', allProjects: true }, toolExec)
  assert.match(real, /fact seed: upserted 3 fact document\(s\)/)
  assert.equal(posts().length, 1, 'upsert mode still batches into one retain request')
  assert.equal(posts()[0].body.items.length, 3)
  const documentIds = posts()[0].body.items.map((item) => item.document_id).sort()
  const expectedIds = multiFacts.slice(0, 3).map((fact) => facts.factDocumentId(fact.factId)).sort()
  assert.deepEqual(documentIds, expectedIds, 'facts from both projects were published under the explicit bypass')
  const rows = readJournalRows()
  const okRow = rows.find((row) => row.event === 'fact_seed_ok')
  assert.ok(okRow)
  assert.equal(okRow.projectCount, 2, 'additive project-count telemetry on the success row')
  assert.equal(JSON.stringify(rows).includes('CLAIM-MARKER-SCOPE'), false, 'journal rows never include claims')
  assert.equal(rows.some((row) => row.event === 'fact_seed_scope_refused'), false, 'no refusal when bypassed')
})

await checkAsync('tool: a single-project registry keeps the existing seed path without a bypass', async () => {
  const singleDir = join(scratch, 'single-facts')
  process.env.HINDSIGHT_TUNER_FACT_DIR = singleDir
  const singleStore = createFileFactStore()
  const singleRegistry = createFactRegistry({ store: singleStore })
  const singleFacts = [
    singleRegistry.add({
      type: 'convention',
      claim: 'Single-project claim one that must seed normally',
      scope: { projectId: 'only-project' },
      evidenceRefs: [{ type: 'source-code', uri: 'one.js', contentHash: 'c'.repeat(64) }],
    }),
    singleRegistry.add({
      type: 'architecture-fact',
      claim: 'Single-project claim two that must seed normally',
      scope: { projectId: 'only-project', branch: 'main' },
      evidenceRefs: [{ type: 'source-code', uri: 'two.js', contentHash: 'd'.repeat(64) }],
    }),
    singleRegistry.add({
      type: 'convention',
      claim: 'Other-project candidate must never count as a scope',
      scope: { projectId: 'other-project' },
      evidenceRefs: [],
    }),
  ]
  for (const fact of singleFacts.slice(0, 2)) {
    // eslint-disable-next-line no-await-in-loop
    await singleRegistry.promote(fact.factId, { validators: FAKE_VALIDATORS })
  }
  clearJournal()
  resetRequests()
  const singleStatePath = seedStatePath()
  assert.equal(singleStatePath, join(singleDir, 'seed-state.json'))
  const output = await factTool.execute({ action: 'seed', dryRun: true }, toolExec)
  assert.match(output, /fact seed dry run: would upsert 2 document\(s\)/, 'single project seeds without allProjects')
  assert.equal(posts().length, 0)
  const rows = readJournalRows()
  assert.equal(rows.some((row) => row.event === 'fact_seed_scope_refused'), false)
  assert.equal(rows.some((row) => row.event === 'fact_seed_dry_run'), true)
  assert.equal(existsSync(singleStatePath), false, 'dry run wrote no seed state')
  process.env.HINDSIGHT_TUNER_FACT_DIR = join(scratch, 'facts')
})

// ---------------------------------------------------------------------------
// v0.34: scope filter on list/get
// ---------------------------------------------------------------------------

// Extra candidate facts exercise tenant/branch/task filters without changing
// the existing seed assertions (all below are added after those checks).
const scopedListFacts = [
  multiRegistry.add({
    type: 'convention',
    claim: 'CLAIM-MARKER-SCOPE tenant scoped listing fact',
    scope: { projectId: 'proj-c', tenantId: 'tenant-x' },
    evidenceRefs: [],
  }),
  multiRegistry.add({
    type: 'convention',
    claim: 'CLAIM-MARKER-SCOPE branch scoped listing fact',
    scope: { projectId: 'proj-d', branch: 'release/1' },
    evidenceRefs: [],
  }),
  multiRegistry.add({
    type: 'convention',
    claim: 'CLAIM-MARKER-SCOPE task scoped listing fact',
    scope: { projectId: 'proj-e', taskId: 'task-9' },
    evidenceRefs: [],
  }),
]
const totalFacts = multiFacts.length + scopedListFacts.length
assert.equal(totalFacts, 7)

await checkAsync('list: scope filters project/branch/tenant/task exactly and shows matched/total', async () => {
  const byProject = await factTool.execute({ action: 'list', scope: { projectId: 'proj-a' } }, toolExec)
  assert.match(byProject, /Facts \(2\/7\) · scope projectId=proj-a/)
  assert.ok(byProject.includes(multiFacts[0].factId) && byProject.includes(multiFacts[1].factId))
  assert.equal(byProject.includes(multiFacts[2].factId), false, 'project-b fact is filtered out')

  const byBranch = await factTool.execute({ action: 'list', scope: { branch: 'release/1' } }, toolExec)
  assert.match(byBranch, /Facts \(1\/7\) · scope branch=release\/1/)
  assert.ok(byBranch.includes(scopedListFacts[1].factId))

  const byTenant = await factTool.execute({ action: 'list', scope: { tenantId: 'tenant-x' } }, toolExec)
  assert.match(byTenant, /Facts \(1\/7\) · scope tenantId=tenant-x/)
  assert.ok(byTenant.includes(scopedListFacts[0].factId))

  const byTask = await factTool.execute({ action: 'list', scope: { taskId: 'task-9' } }, toolExec)
  assert.match(byTask, /Facts \(1\/7\) · scope taskId=task-9/)
  assert.ok(byTask.includes(scopedListFacts[2].factId))
})

await checkAsync('list: combined status/type+scope, trim, empty scope and zero matches', async () => {
  const combined = await factTool.execute({
    action: 'list', status: 'verified', type: 'decision', scope: { projectId: 'proj-b' },
  }, toolExec)
  assert.match(combined, /Facts \(1\/1\) · scope projectId=proj-b/)
  assert.ok(combined.includes(multiFacts[2].factId))

  const trimmed = await factTool.execute({ action: 'list', scope: { projectId: '  proj-a  ' } }, toolExec)
  const plain = await factTool.execute({ action: 'list', scope: { projectId: 'proj-a' } }, toolExec)
  assert.equal(trimmed, plain, 'scope values are trimmed')

  const unscoped = await factTool.execute({ action: 'list' }, toolExec)
  const emptyScope = await factTool.execute({ action: 'list', scope: {} }, toolExec)
  assert.equal(emptyScope, unscoped, 'empty scope means no filter (format unchanged)')
  assert.match(unscoped, new RegExp(`^Facts \\(${totalFacts}\\) · `))
  assert.equal((unscoped.match(/^- /gm) ?? []).length, totalFacts)

  const zero = await factTool.execute({ action: 'list', scope: { projectId: 'missing-project' } }, toolExec)
  assert.match(zero, /^No facts match scope projectId=missing-project · /)
  assert.equal(/fact-[0-9a-f]{16}/.test(zero), false, 'zero-match message lists no facts')
  assert.equal(zero.includes('CLAIM-MARKER-SCOPE'), false)
})

await checkAsync('list/get: scoped read-only calls are deterministic and journal nothing new', async () => {
  const before = readJournalRows().length
  const first = await factTool.execute({ action: 'list', scope: { projectId: 'proj-a' } }, toolExec)
  const second = await factTool.execute({ action: 'list', scope: { projectId: 'proj-a' } }, toolExec)
  assert.equal(second, first, 'scoped list output is deterministic')
  await factTool.execute({ action: 'get', factId: multiFacts[0].factId, scope: { projectId: 'proj-a' } }, toolExec)
  const after = readJournalRows().length
  assert.equal(after, before, 'list/get emit no journal rows')
})

await checkAsync('get: scope mismatch hides the fact; match/absent-scope behavior is unchanged', async () => {
  const factId = multiFacts[2].factId
  const mismatch = await factTool.execute({ action: 'get', factId, scope: { projectId: 'proj-a' } }, toolExec)
  assert.equal(mismatch, `No fact ${factId} in scope.`)
  assert.equal(mismatch.includes('CLAIM-MARKER-SCOPE'), false)
  assert.equal(mismatch.includes('{'), false, 'mismatch never echoes the fact record')

  const match = await factTool.execute({ action: 'get', factId, scope: { projectId: 'proj-b' } }, toolExec)
  assert.equal(JSON.parse(match).factId, factId)
  const unscoped = await factTool.execute({ action: 'get', factId }, toolExec)
  assert.deepEqual(JSON.parse(unscoped), JSON.parse(match), 'absent scope returns the same record')

  const absent = await factTool.execute({ action: 'get', factId: 'fact-0000000000000000', scope: { projectId: 'proj-a' } }, toolExec)
  assert.equal(absent, 'No fact fact-0000000000000000.')
  assert.equal(absent.includes('in scope'), false)
})

await checkAsync('list/get: invalid scope shapes are rejected with actionable scope-only text', async () => {
  const cases = [
    [{ action: 'list', scope: 'proj-a' }, /hindsight_fact list: scope must be an object/],
    [{ action: 'list', scope: { project: 'proj-a' } }, /hindsight_fact list: scope has unknown field "project"/],
    [{ action: 'list', scope: { projectId: 42 } }, /hindsight_fact list: scope\.projectId must be a string/],
    [{ action: 'get', factId: multiFacts[0].factId, scope: ['proj-a'] }, /hindsight_fact get: scope must be an object/],
    [{ action: 'get', factId: multiFacts[0].factId, scope: { branch: 7 } }, /hindsight_fact get: scope\.branch must be a string/],
  ]
  for (const [args, pattern] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const output = await factTool.execute(args, toolExec)
    assert.match(output, pattern)
    assert.equal(output.includes('CLAIM-MARKER-SCOPE'), false)
    assert.equal(output.includes('fact-'), false, 'validation errors echo no fact ids')
  }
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

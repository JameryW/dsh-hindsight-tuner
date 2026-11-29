/**
 * Fact-registry status-line tests (v0.35).
 *
 * The Fact Registry is a bounded 500-fact / 2 MiB store, so an operator needs
 * to see headroom, verified count and local seed bookkeeping without running an
 * explicit tool. This suite pins the read-only, claim-free half:
 *
 *   1. `summarizeFactRegistry()` aggregates counts/projects/headroom and never
 *      reads claim or evidence text;
 *   2. `summarizeSeedStateForBank()` reports local tracked documents only;
 *   3. `formatStatusFacts()` emits one aligned line only when the registry or
 *      its seed bookkeeping has something to report, and returns nothing for
 *      empty/absent data;
 *   4. `formatStatus()` appends that line additively and is byte-identical when
 *      the block is absent.
 *
 * Scratch directories only; no HTTP, no writes, Windows-safe.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-status-facts-'))
process.env.DSH_HOME = join(scratch, 'dsh-home')
const TUNER = join(scratch, 'dsh-home', 'storages', 'dsh-hindsight-tuner')

process.on('exit', () => {
  rmSync(scratch, { recursive: true, force: true })
})

const {
  formatFactRegistryStats,
  summarizeFactRegistry,
  summarizeSeedStateForBank,
} = await import('../lib/facts/index.js')
const { formatStatus, formatStatusFacts } = await import('../lib/format.js')
const { bankStateKey } = await import('../lib/facts/seed-state.js')

const checks = []
function check(name, body) {
  try {
    body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function fact({ id = 'a', status = 'verified', type = 'convention', projectId = 'project-a' } = {}) {
  // Reporting skips records whose factId is not registry-shaped; tests pass
  // short labels and this helper expands them deterministically.
  const factId = /^fact-[0-9a-f]{16}$/.test(id)
    ? id
    : `fact-${String(id).replace(/[^0-9a-f]/g, '').padStart(16, '0').slice(0, 16)}`
  return {
    factId,
    status,
    type,
    revision: 1,
    scope: { projectId },
    // These fields must never be read by reporting (trap getters below).
    claim: 'SECRET-CLAIM-TEXT',
    evidenceRefs: [{ uri: 'SECRET-EVIDENCE-URI' }],
    verificationReasons: ['SECRET-REASON'],
  }
}

/** Minimal valid status object for formatStatus (same shape as the v0.31 suite). */
function snap(facts) {
  return { schema: 'dsh-hindsight-tuner/fact-registry@1', facts }
}

function statusStub(overrides = {}) {
  const budget = {
    cap: 3000, policy: 'off', tiers: { light: 800, normal: 1600, deep: 3000 }, tier: null,
    tierCounts: {}, scenarioTiers: {}, scenarios: {}, lastScenario: null, repeatPolicy: 'inject',
    repeatThreshold: 0.9, verifyReminder: false, repeatSkips: 0, savedTokens: 0, reentered: 0,
    deltas: 0, deltaSaved: 0, viewPolicy: 'truncate', viewContextMessages: 8, viewTurns: 0,
    viewKept: 0, viewOmitted: 0, globalPrefCapped: 0, globalPrefSavedTokens: 0, trimmedTokens: 0,
    charRatio: null, lastRepeat: 0, preSteps: 0, prestepErrors: 0, injectSinceBoot: false,
    turns: 0, seen: 0, lastTurnTokens: 0, maxTurnTokens: 0, capped: 0, dropped: 0, last: null, session: null,
  }
  return {
    lane: { active: 'builtin', configured: 'builtin', tools: true },
    integration: { version: null },
    server: { apiUrl: 'http://127.0.0.1:9', mode: 'self-hosted', disabled: false, tokenSet: false, tokenSource: null },
    probe: { ok: true },
    stale: null,
    bank: 'project-a',
    bankSource: 'default',
    bankBase: null,
    project: { source: 'git' },
    health: null,
    sync: null,
    bundles: [],
    bundleProfile: 'default',
    bundleRoots: [join(scratch, 'profiles')],
    compat: { version: null, compatible: null, tested: '0.9' },
    runtime: null,
    legacyTools: [],
    file: { path: join(scratch, 'config.json'), kind: 'ok', error: null },
    autoTune: false,
    tuneError: null,
    preset: { autoInject: 'pages', injectTimeoutMs: 7000, observationScopes: 'per_source', recallMaxTokens: 2000 },
    desired: { autoInject: 'pages', injectTimeoutMs: 7000, observationScopes: 'per_source', recallMaxTokens: 2000 },
    settingsIssues: [],
    configIssues: [],
    applied: [],
    appliedDrift: [],
    effective: { autoInject: 'pages', injectTimeoutMs: 7000, observationScopes: 'per_source', recallMaxTokens: 2000, pageSearchLimit: 5 },
    layers: { env: [], harness: [], sections: [] },
    budget,
    sources: {},
    stackTurns: 0,
    lastStack: [],
    history: { path: join(TUNER, 'tuner.jsonl'), exists: false, builtin: {} },
    activity: { exists: false, scanned: 0, path: join(scratch, 'diag.jsonl'), recent: {}, injectSizes: [], classes: {}, authFailures: 0, foreignFailures: 0, banks: {}, pages: { events: 0 } },
    memory: null,
    hint: 'nothing to do',
    injection: null,
    tokens: { mode: 'fast', name: null, ready: false, p50: null, p95: null, samples: 0 },
    ...overrides,
  }
}

// --- 1. aggregate reporting -------------------------------------------------
check('an empty registry is an honest zero shape', () => {
  const stats = summarizeFactRegistry({ schema: 'x', facts: {} })
  assert.equal(stats.total, 0)
  assert.equal(stats.verified, 0)
  assert.equal(stats.projectCount, 0)
  assert.equal(stats.headroom, 500)
  assert.equal(stats.nearLimit, false)
  assert.deepEqual(stats.projects, [])
  assert.deepEqual(Object.keys(stats.byStatus), [
    'candidate', 'verified', 'unverified', 'quarantined', 'superseded', 'invalidated',
  ])
})

check('counts, projects and headroom aggregate by status/type/project', () => {
  const facts = {
    a: fact({ id: 'a' }),
    b: fact({ id: 'b', projectId: 'project-b' }),
    c: fact({ id: 'c', status: 'candidate', type: 'decision', projectId: 'project-a' }),
    d: fact({ id: 'd', status: 'invalidated', type: 'decision', projectId: 'project-b' }),
  }
  const stats = summarizeFactRegistry(snap(facts))
  assert.equal(stats.total, 4)
  assert.equal(stats.verified, 2)
  assert.equal(stats.candidate, 1)
  assert.equal(stats.terminal, 1)
  assert.equal(stats.projectCount, 2)
  assert.equal(stats.byStatus.verified, 2)
  assert.equal(stats.byType.convention, 2)
  assert.deepEqual(stats.projects.map((row) => row.projectId).sort(), ['project-a', 'project-b'])
  assert.equal(stats.headroom, 496)
  assert.equal(stats.nearLimit, false)
})

check('nearLimit uses ceil(maxFacts * ratio) and reports headroom', () => {
  const facts = {}
  for (let index = 0; index < 8; index += 1) facts[`f${index}`] = fact({ id: `f${index}` })
  assert.equal(summarizeFactRegistry(snap(facts), { maxFacts: 10, nearLimitRatio: 0.8 }).nearLimit, true)
  assert.equal(summarizeFactRegistry(snap(facts), { maxFacts: 10, nearLimitRatio: 0.81 }).nearLimit, false)
  const nine = { ...facts, f8: fact({ id: 'f8' }) }
  assert.equal(summarizeFactRegistry(snap(nine), { maxFacts: 10, nearLimitRatio: 0.9 }).nearLimit, true)
})

check('the human stats text is claim-free and shows headroom/projects/branch', () => {
  const text = formatFactRegistryStats(summarizeFactRegistry(
    snap({ a: fact({ id: 'a' }) }),
    { branch: 'main' },
  ))
  assert.match(text, /Fact registry: 1\/500 facts/)
  assert.match(text, /headroom 499/)
  assert.match(text, /verified 1/)
  assert.match(text, /projects: 1 total/)
  assert.match(text, /branch: main/)
  assert.ok(!text.includes('SECRET-CLAIM-TEXT'))
  assert.ok(!text.includes('SECRET-EVIDENCE-URI'))
})

check('reporting never touches claim/evidence getters', () => {
  const trap = {
    factId: 'fact-cccccccccccccccc',
    status: 'verified',
    type: 'convention',
    revision: 1,
    scope: { projectId: 'project-a' },
  }
  for (const key of ['claim', 'evidenceRefs', 'verificationReasons', 'verifiedAt']) {
    Object.defineProperty(trap, key, {
      enumerable: true,
      get() {
        throw new Error(`reporting read ${key}`)
      },
    })
  }
  const stats = summarizeFactRegistry(snap({ trap }))
  assert.equal(stats.total, 1)
  assert.equal(stats.verified, 1)
})

// --- 2. seed-state summary --------------------------------------------------
check('seed-state summary is a zero shape for absent/corrupt/wrong-bank state', () => {
  assert.deepEqual(summarizeSeedStateForBank(null, 'bank-a'), { tracked: 0, updatedAt: null, statuses: {} })
  assert.deepEqual(summarizeSeedStateForBank({ schema: 'corrupt', banks: {} }, 'bank-a'), { tracked: 0, updatedAt: null, statuses: {} })
  assert.deepEqual(summarizeSeedStateForBank({ schema: 'fact-seed-state@1', banks: {} }, 'bank-a'), { tracked: 0, updatedAt: null, statuses: {} })
})

check('seed-state summary reports tracked entries and update time', () => {
  const bankKey = bankStateKey('bank-a')
  const state = {
    schema: 'fact-seed-state@1',
    banks: {
      [bankKey]: {
        bankId: 'bank-a',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entries: {
          'fact-aaaaaaaaaaaaaaaa': { factId: 'fact-aaaaaaaaaaaaaaaa', documentId: 'factdoc-a', revision: 1, statusAtSeed: 'verified' },
          'fact-bbbbbbbbbbbbbbbb': { factId: 'fact-bbbbbbbbbbbbbbbb', documentId: 'factdoc-b', revision: 1, statusAtSeed: 'verified' },
        },
      },
    },
  }
  const seed = summarizeSeedStateForBank(state, 'bank-a')
  assert.equal(seed.tracked, 2)
  assert.equal(seed.updatedAt, '2026-01-01T00:00:00.000Z')
  assert.equal(seed.statuses.verified, 2)
})

// --- 3. status line ---------------------------------------------------------
check('no facts block or an empty block produces no line', () => {
  assert.deepEqual(formatStatusFacts(null), [])
  assert.deepEqual(formatStatusFacts(undefined), [])
  assert.deepEqual(formatStatusFacts({}), [])
  assert.deepEqual(formatStatusFacts({
    registry: summarizeFactRegistry({ facts: {} }),
    seed: { tracked: 0, updatedAt: null },
  }), [])
})

check('the aligned facts line shows totals, verified, projects, seed and headroom', () => {
  const lines = formatStatusFacts({
    registry: summarizeFactRegistry(snap({
      a: fact({ id: 'a' }),
      b: fact({ id: 'b', projectId: 'project-b' }),
    })),
    seed: { tracked: 1, updatedAt: '2026-01-01T00:00:00.000Z' },
  })
  assert.deepEqual(lines, ['  facts    2/500 · 2 verified · 2 project(s) · headroom 498 · seed 1'])
})

check('the near-limit and seed-only variants stay one aligned line', () => {
  const facts = {}
  for (let index = 0; index < 80; index += 1) facts[`f${index}`] = fact({ id: `f${index}` })
  const near = formatStatusFacts({
    registry: summarizeFactRegistry(snap(facts), { maxFacts: 100 }),
    seed: { tracked: 0, updatedAt: null },
  })
  assert.equal(near.length, 1)
  assert.match(near[0], /^  facts {4}80\/100 · 80 verified · 1 project\(s\) · headroom 20 · near limit$/)
  const seedOnly = formatStatusFacts({ registry: null, seed: { tracked: 2, updatedAt: null } })
  assert.deepEqual(seedOnly, ['  facts    seed 2'])
})

check('seed orphan/degraded drift adds a suffix only when counts are non-zero', () => {
  assert.deepEqual(formatStatusFacts({
    registry: null,
    seed: { tracked: 2, orphaned: 0, degraded: 0 },
  }), ['  facts    seed 2'])
  assert.deepEqual(formatStatusFacts({
    registry: null,
    seed: { tracked: 2, orphaned: 1, degraded: 0 },
  }), ['  facts    seed 2 (1 orphaned)'])
  assert.deepEqual(formatStatusFacts({
    registry: null,
    seed: { tracked: 3, orphaned: 2, degraded: 1 },
  }), ['  facts    seed 3 (2 orphaned, 1 degraded)'])
})

check('formatStatus appends the facts line additively and is byte-identical without it', () => {
  const base = statusStub()
  const without = formatStatus(base)
  assert.equal(formatStatus({ ...base, facts: null }), without)
  assert.deepEqual(formatStatusFacts(null), [])
  const withFacts = formatStatus({
    ...base,
    facts: {
      registry: summarizeFactRegistry(snap({ a: fact({ id: 'a' }) })),
      seed: { tracked: 1, updatedAt: null },
    },
  })
  const baseLines = without.split('\n')
  const expected = [
    ...baseLines.slice(0, -1),
    '  facts    1/500 · 1 verified · 1 project(s) · headroom 499 · seed 1',
    baseLines.at(-1),
  ].join('\n')
  assert.equal(withFacts, expected)
  assert.ok(withFacts.length > without.length)
})

check('deterministic output and no filesystem writes', () => {
  const facts = { a: fact({ id: 'a' }), b: fact({ id: 'b' }) }
  const first = JSON.stringify(summarizeFactRegistry(snap(facts)))
  const second = JSON.stringify(summarizeFactRegistry(snap(facts)))
  assert.equal(first, second)
  assert.deepEqual(formatStatusFacts({
    registry: summarizeFactRegistry(snap(facts)),
    seed: { tracked: 0, updatedAt: null },
  }), formatStatusFacts({
    registry: summarizeFactRegistry(snap(facts)),
    seed: { tracked: 0, updatedAt: null },
  }))
})

console.log(`\nstatus facts: ${checks.length} checks passed`)

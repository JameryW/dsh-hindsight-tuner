/**
 * Surface test for the dashboard snapshot builder.
 *
 * Runs the real `buildDashboardSnapshot` against a loopback mock daemon and a
 * temporary HINDSIGHT_CONFIG, so the browser panel's contract is asserted with
 * no live bank, no token and no DSH host running. Zero dependencies; run with
 * `node test/surface.mjs`.
 *
 * Covered here:
 *  - injection precedence: the Hindsight config file (effective) wins over the
 *    tuner settings defaults for autoInject / recallMaxTokens /
 *    observationScopes / injectTimeoutMs, and the governor-owned cap still comes
 *    from settings;
 *  - page tree walking: every nested page and folder is counted, folders are not
 *    presented as previewable page rows;
 *  - document/session totals: true totals from the API instead of the sum of the
 *    truncated rows, with rows still capped;
 *  - the short snapshot cache: a second build inside the TTL adds no daemon
 *    requests, `cache: false` rebuilds, and the cache key includes sessionId.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// --- isolation --------------------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), 'hindsight-surface-'))
const configPath = join(scratch, 'coding-agent.json')
const dshHome = join(scratch, 'dsh')
mkdirSync(dshHome, { recursive: true })
// A scratch HOME keeps readBackend() away from this machine's real profile.
process.env.HOME = join(scratch, 'home')
process.env.USERPROFILE = process.env.HOME
process.env.DSH_HOME = dshHome
process.env.HINDSIGHT_CONFIG = configPath
for (const name of [
  'HINDSIGHT_API_URL',
  'HINDSIGHT_API_TOKEN',
  'HINDSIGHT_SERVER_MODE',
  'HINDSIGHT_API_PORT',
  'HINDSIGHT_DISABLED',
  'HINDSIGHT_AUTO_INJECT',
  'HINDSIGHT_OBSERVATION_SCOPES',
  'HINDSIGHT_INJECT_TIMEOUT_MS',
]) {
  delete process.env[name]
}

// --- mock daemon ------------------------------------------------------------
const hits = []

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const pageTreeBody = {
  bank_id: 'surface-bank',
  roots: [
    {
      id: 'folder-core',
      kind: 'folder',
      name: 'Core',
      children: [
        { id: 'page-one', kind: 'page', name: 'One', description: 'first page' },
        {
          id: 'folder-nested',
          kind: 'folder',
          name: 'Nested',
          children: [
            {
              id: 'page-two',
              kind: 'page',
              name: 'Two',
              description: 'second page',
              is_stale: true,
              last_refresh_failed_at: '2026-11-02T00:00:00.000Z',
            },
            {
              id: 'folder-deep',
              kind: 'folder',
              name: 'Deep',
              children: [{ id: 'page-three', kind: 'page', name: 'Three' }],
            },
          ],
        },
      ],
    },
    { id: 'page-root', kind: 'page', name: 'Root' },
  ],
}

const statsBody = {
  total_nodes: 120,
  total_observations: 30,
  total_documents: 20,
  pending_consolidation: 2,
  pending_operations: 1,
  failed_operations: 0,
  operations_by_status: { pending: 1, completed: 3 },
  nodes_by_fact_type: { world: 10, experience: 20, observation: 30 },
  links_by_link_type: { entity: 5 },
  total_links: 15,
  last_memory_write_at: '2026-11-02T00:00:00.000Z',
  last_consolidated_at: '2026-11-01T00:00:00.000Z',
}

// Thirty distinct sessions inside the document window, while the bank itself
// reports forty documents. Visible session rows stay capped at 24, so a card
// that sums those rows still cannot pass as the bank total.
const documentItems = Array.from({ length: 30 }, (_, index) => {
  const sessionId = `session-${String(index + 1).padStart(2, '0')}`
  return {
    id: `doc:${sessionId}:${index}`,
    text_length: 100 + index,
    memory_unit_count: 2,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: new Date(Date.parse('2026-11-01T00:00:00.000Z') + index * 60_000).toISOString(),
    document_metadata: { session_id: sessionId, source: 'session' },
  }
})

const documentsBody = {
  total: 40,
  items: documentItems,
}

const failuresBody = {
  total: 4,
  operations: [
    {
      id: 'fail-1',
      task_type: 'refresh_mental_model',
      status: 'failed',
      updated_at: '2026-11-02T00:00:00.000Z',
      error_message: "Task exceeded the 300s wall-clock limit for 'refresh_mental_model' (stage=llm.openai.reflect.attempt=1/4.backoff) and was cancelled. Raise HINDSIGHT_OPERATION_TIMEOUT.",
    },
    {
      id: 'fail-2',
      task_type: 'refresh_mental_model',
      status: 'failed',
      updated_at: '2026-11-02T01:00:00.000Z',
      error_message: "Task exceeded the 300s wall-clock limit for 'refresh_mental_model' (stage=llm.openai.mental_model_delta_ops.attempt=1/4.backoff) and was cancelled.",
    },
    {
      id: 'fail-3',
      task_type: 'retain',
      status: 'failed',
      updated_at: '2026-11-02T02:00:00.000Z',
      error_message: 'upstream rejected the document',
    },
    {
      id: 'fail-4',
      task_type: 'retain',
      status: 'failed',
      updated_at: '2026-11-02T03:00:00.000Z',
      error_message: 'Authorization: Bearer sk-secret1234567890abcdef rejected',
    },
  ],
}

const operationsBody = {
  operations: [
    {
      id: 'op-1',
      task_type: 'retain',
      status: 'completed',
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-11-01T00:00:03.000Z',
      progress: { processed: 2, total: 2, detail: { facts_committed: 4 } },
    },
  ],
}

const growthBody = {
  period: '7d',
  buckets: [{ time: '2026-11-01T00:00:00.000Z', world: 1, experience: 2, observation: 3 }],
}

const heatmapBody = {
  period: '90d',
  buckets: [
    { time: '2026-10-01T00:00:00.000Z', world: 1, experience: 0, observation: 0 },
    { time: '2026-11-01T00:00:00.000Z', world: 0, experience: 2, observation: 0 },
  ],
}

const memoriesBody = {
  total: 3,
  items: [
    {
      id: 'mem-1',
      text: 'the fixture remembers things',
      fact_type: 'world',
      state: 'confirmed',
      tags: ['fixture'],
      updated_at: '2026-11-01T00:00:00.000Z',
    },
  ],
}

const entitiesBody = {
  total: 2,
  items: [{ id: 'entity-1', canonical_name: 'Tuner', mention_count: 3, last_seen: '2026-11-01T00:00:00.000Z' }],
}

const tagsBody = {
  total: 2,
  items: [{ tag: 'source:chat', count: 2 }],
}

const mock = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  hits.push(`${req.method} ${url.pathname}${url.search}`)
  if (url.pathname === '/health') {
    json(res, 200, { status: 'ok', database: 'connected' })
    return
  }
  const match = /^\/v1\/default\/banks\/([^/]+)(\/.*)$/.exec(url.pathname)
  if (!match) {
    json(res, 404, { detail: 'not found' })
    return
  }
  switch (match[2]) {
    case '/stats':
      json(res, 200, statsBody)
      return
    case '/pages/tree':
      json(res, 200, pageTreeBody)
      return
    case '/operations':
      json(res, 200, url.searchParams.get('status') === 'failed' ? failuresBody : operationsBody)
      return
    case '/documents':
      json(res, 200, documentsBody)
      return
    case '/stats/memories-timeseries':
      json(res, 200, url.searchParams.get('period') === '90d' ? heatmapBody : growthBody)
      return
    case '/memories/list':
      json(res, 200, memoriesBody)
      return
    case '/entities':
      json(res, 200, entitiesBody)
      return
    case '/tags':
      json(res, 200, tagsBody)
      return
    default:
      json(res, 404, { detail: `unrouted ${match[2]}` })
  }
})

await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
const { port } = mock.address()

// The file config is the "effective" layer the lane actually runs; `settings`
// below is the tuner default the panel used to prefer.
writeFileSync(configPath, JSON.stringify({
  apiUrl: `http://127.0.0.1:${port}`,
  apiToken: 'surface-test-token',
  serverMode: 'self-hosted',
  bankId: 'surface-bank',
  autoInject: 'recall',
  injectTimeoutMs: 4000,
  recallOptions: { max_tokens: 777 },
  observationScopes: 'per_source',
  // Governor/tuner-owned knobs: the lane never reads them from this file, so the
  // card must keep reporting the settings value even though the file names one.
  maxInjectTokens: 2500,
  budgetPolicy: 'adaptive',
  budgetTiers: { light: 800, normal: 1600, deep: 3000 },
}, null, 2))

const { buildDashboardSnapshot, clearDashboardCache } = await import('../lib/dashboard.js')

const settings = {
  autoInject: 'pages',
  injectTimeoutMs: 9999,
  recallMaxTokens: 1234,
  observationScopes: 'off',
  maxInjectTokens: 4321,
  budgetPolicy: 'off',
  budgetTiers: { light: 100, normal: 200, deep: 300 },
}

const cwd = scratch
const sessionId = 'surface-session'

// --- injection precedence ----------------------------------------------------
clearDashboardCache()
const before = hits.length
const snapshot = await buildDashboardSnapshot({ cwd, sessionId, settings })
const firstSweep = hits.length - before

assert.equal(snapshot.ok, true, 'the mock daemon produces a healthy snapshot')
assert.equal(snapshot.server.disabled, false, 'the loopback fixture server is enabled')
assert.equal(snapshot.injection.autoInject, 'recall', 'the config file wins over settings.autoInject')
assert.equal(snapshot.injection.recallMaxTokens, 777, 'recallOptions.max_tokens wins over settings.recallMaxTokens')
assert.equal(snapshot.injection.observationScopes, 'per_source', 'the config file wins over settings.observationScopes')
assert.equal(snapshot.injection.injectTimeoutMs, 4000, 'the config file wins over settings.injectTimeoutMs')
assert.equal(snapshot.injection.maxInjectTokens, 4321, 'the governor-owned cap still comes from settings')
assert.equal(snapshot.injection.budgetPolicy, 'off', 'the governor policy still comes from settings')
assert.deepEqual(snapshot.injection.budgetTiers, { light: 100, normal: 200, deep: 300 }, 'governor tiers still come from settings')

// The panel's hierarchy block reads these counters; they must exist even when
// the journal has no hierarchy row, or the client cannot tell "never ran" from
// "ran and found nothing".
assert.deepEqual(
  snapshot.retrieval,
  {
    hierarchy: {
      turns: 0,
      views: 0,
      hits: 0,
      attached: 0,
      unattached: 0,
      evidenceKept: 0,
      evidenceDropped: 0,
    },
  },
  'the snapshot always carries the hierarchy counters',
)

// --- nested page tree -------------------------------------------------------
assert.equal(snapshot.pages.ok, true, 'pages read from the fixture tree')
assert.equal(snapshot.pages.count, 4, 'every nested page is counted at any depth')
assert.equal(snapshot.pages.folderCount, 3, 'folders are counted separately from pages')
assert.equal(snapshot.pages.freshCount, 3, 'fresh pages are counted at any depth')
assert.equal(snapshot.pages.staleCount, 1, 'stale pages are counted at any depth')
assert.deepEqual(
  snapshot.pages.rows.map((row) => row.id).sort(),
  ['page-one', 'page-root', 'page-three', 'page-two'],
  'page rows hold pages only, never folders',
)
const staleRow = snapshot.pages.rows.find((row) => row.id === 'page-two')
assert.equal(staleRow.stale, true)
assert.equal(staleRow.lastRefreshFailedAt, '2026-11-02T00:00:00.000Z')

// --- document/session totals -------------------------------------------------
assert.equal(snapshot.documents.ok, true)
assert.equal(snapshot.documents.rows.length, 8, 'document rows stay capped')
assert.equal(snapshot.documents.sessions.length, 24, 'session rows stay capped')
assert.equal(snapshot.documents.totals.sessions, 30, 'totals count every session in the window, not the visible rows')
assert.equal(snapshot.documents.totals.documents, 40, 'totals use the API total, not the truncated rows')
assert.deepEqual(snapshot.documents.sources, [{ source: 'session', count: 30 }], 'source counts use the whole window, not the eight visible rows')
assert.equal(snapshot.documents.sessions[0].memoryUnits, 2, 'session cards can show memory units from the window')
assert.equal(snapshot.growth.period, '7d', 'the chart stays on the 7-day series')
assert.equal(snapshot.growth.rows.length, 1, 'the 7-day series is not replaced by the heatmap')
assert.equal(snapshot.growth.heatmap.period, '90d', 'the heatmap reads the 90-day series')
assert.equal(snapshot.growth.heatmap.rows.length, 2, 'heatmap buckets stay separate from the chart')
assert.equal(snapshot.growth.heatmap.rows[1].total, 2, 'heatmap totals sum the fact types')
assert.equal(snapshot.operations.rows.length, 1, 'the recent operation list stays on the unfiltered window')
assert.equal(snapshot.operations.rows[0].taskType, 'retain', 'failed-only rows do not replace the recent list')
assert.equal(snapshot.operations.failures.total, 4, 'failure total comes from the failed-status query')
assert.equal(snapshot.operations.failures.rows.length, 4, 'failure rows keep the failed-status window')
assert.equal(snapshot.operations.failures.rows[0].timeoutSeconds, 300, 'timeout failures keep the wall-clock seconds')
assert.equal(snapshot.operations.failures.rows[0].stage, 'reflect', 'timeout stage is the leaf before attempt')
assert.equal(snapshot.operations.failures.rows[0].message, null, 'timeout failures do not keep the advisory tail')
assert.equal(snapshot.operations.failures.rows[1].stage, 'mental_model_delta_ops', 'delta stage stays distinct from reflect')
assert.equal(snapshot.operations.failures.rows[2].message, 'upstream rejected the document', 'non-timeout failures keep a short message')
assert.equal(snapshot.operations.failures.rows[3].message.includes('sk-secret1234567890abcdef'), false, 'failure message scrubs bearer/API tokens')
assert.ok(snapshot.operations.failures.rows[3].message.includes('[REDACTED]'), 'failure message marks redacted secrets')
const visibleRowSum = snapshot.documents.sessions.reduce((sum, session) => sum + session.documents, 0)
assert.ok(visibleRowSum < snapshot.documents.totals.documents, 'the truncated row sum can no longer pose as the bank total')

// --- snapshot cache ----------------------------------------------------------
assert.ok(firstSweep >= 8, `a cold snapshot fans out to the daemon (${firstSweep} requests)`)
const cached = await buildDashboardSnapshot({ cwd, sessionId, settings })
assert.equal(cached.generatedAt, snapshot.generatedAt, 'a cached build returns the stored snapshot unchanged')
assert.equal(hits.length - before, firstSweep, 'a second build inside the TTL adds no daemon requests')

const forced = await buildDashboardSnapshot({ cwd, sessionId, settings, cache: false })
assert.equal(forced.ok, true)
assert.equal(hits.length - before, firstSweep * 2, 'cache:false bypasses the cached snapshot')

await buildDashboardSnapshot({ cwd, sessionId: 'another-session', settings })
assert.equal(hits.length - before, firstSweep * 3, 'the cache key includes sessionId')

clearDashboardCache()
await buildDashboardSnapshot({ cwd, sessionId, settings })
assert.equal(hits.length - before, firstSweep * 4, 'clearDashboardCache forces the next build')

// Three panels mounting together are one burst: the in-flight promise is shared
// just like the cached payload.
clearDashboardCache()
const burstBefore = hits.length
await Promise.all([
  buildDashboardSnapshot({ cwd, sessionId, settings }),
  buildDashboardSnapshot({ cwd, sessionId, settings }),
  buildDashboardSnapshot({ cwd, sessionId, settings }),
])
assert.equal(hits.length - burstBefore, firstSweep, 'three concurrent builds share one daemon sweep')

await new Promise((resolve) => mock.close(resolve))
console.log(`surface: all checks passed (cold sweep ${firstSweep} daemon requests, cached builds 0, 3-panel burst ${firstSweep})`)

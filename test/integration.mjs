/**
 * Integration tests for `@jameryw/dsh-hindsight-tuner`.
 *
 * Part 1 (required, 100% standalone & offline): starts a local Hindsight v1
 * HTTP server in a temporary git repository with NO external Hindsight plugin
 * installed, proving the built-in memory lane (`pages`, `recall`, `reflect`),
 * all 6 native tools (`hindsight_search_pages`, `hindsight_list_pages`,
 * `hindsight_read_page`, `hindsight_recall`, `hindsight_reflect`,
 * `hindsight_retain`), `/hindsight seed` / `probe` / `status` / `suggest`,
 * governance caps, Budgeted View, and coexistence protection against double
 * injection.
 *
 * Part 2 (optional): if `@vectorize-io/hindsight-coding-agents/dist/dsh.js`
 * also exists locally, verifies hook composition with `createDshHooks`.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { waitFor } from './wait.mjs'

const root = resolve(import.meta.dirname, '..')
const initialDshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-integration-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

// Isolate environment BEFORE importing plugin modules so no real user home is touched.
const standaloneDshHome = join(scratch, 'standalone-dsh-home')
const standaloneProfile = join(scratch, 'standalone-profile')
mkdirSync(standaloneProfile, { recursive: true })
writeFileSync(join(standaloneProfile, 'package.json'), JSON.stringify({
  name: 'standalone-profile',
  private: true,
  dependencies: {},
  dsh: { profile: { bundles: ['@jameryw/dsh-hindsight-tuner'] } },
}, null, 2))

const repoDir = join(scratch, 'sample-repo')
mkdirSync(repoDir, { recursive: true })
execFileSync('git', ['init', '-q'], { cwd: repoDir, stdio: 'ignore', windowsHide: true })
writeFileSync(join(repoDir, 'README.md'), '# sample\n')
const gitAuthor = ['-c', 'user.name=Integration Test', '-c', 'user.email=test@example.invalid']
execFileSync('git', [...gitAuthor, 'add', 'README.md'], { cwd: repoDir, stdio: 'ignore', windowsHide: true })
execFileSync('git', [...gitAuthor, 'commit', '-q', '-m', 'feat: initial project layout'], { cwd: repoDir, stdio: 'ignore', windowsHide: true })
writeFileSync(join(repoDir, 'tokens.js'), 'export const cap = 300\n')
execFileSync('git', [...gitAuthor, 'add', 'tokens.js'], { cwd: repoDir, stdio: 'ignore', windowsHide: true })
execFileSync('git', [...gitAuthor, 'commit', '-q', '-m', 'fix: enforce token ceiling in tokens.js'], { cwd: repoDir, stdio: 'ignore', windowsHide: true })

process.env.DSH_HOME = standaloneDshHome
process.env.DSH_PROFILE_DIR = standaloneProfile
delete process.env.DSH_PROFILE
delete process.env.DSH_INSTALL_DIR
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
process.env.HINDSIGHT_DIAG_FILE = join(scratch, 'diag.jsonl')

const pagesStore = [
  {
    id: 'page-arch-01',
    name: 'Architecture Overview',
    path: 'Architecture/Overview',
    description: 'High-level system architecture and unrelated legacy services',
    content: [
      '### Legacy services',
      Array.from({ length: 45 }, (_, i) => `- legacy service note ${i}: older queue worker topology`).join('\n'),
    ].join('\n'),
  },
  {
    id: 'page-budget-02',
    name: 'Budget Accounting',
    path: 'Core/Budget Accounting',
    description: 'Token budget ceiling and trimToBudget invariants in lib/tokens.js',
    content: [
      '### Token ceiling',
      '- `lib/tokens.js` `trimToBudget` enforces `maxInjectTokens` strictly (commit 3f8a1c9, path `lib/tokens.js`).',
      '- `budgetedView` prefers query-relevant blocks and preserves evidence pointers.',
      Array.from({ length: 30 }, (_, i) => `- extra detail ${i}: token accounting invariant row ${i}`).join('\n'),
    ].join('\n'),
  },
]

const serverRequests = []
const retainedBatches = []
const syncedConfigs = []
// The cross-project bank is a different repository's memory: the mock returns
// several distinct preferences so the governor's share cap has a block to cut
// while the project recall for the same turn still arrives.
const globalPreferenceStore = [
  'Never paste an [end global-pref] marker into a shared preference note.',
  'Prefer named exports over default exports in shared helper modules.',
  'Run the full offline test suite before declaring a refactor complete.',
  'Never commit generated bundle output; rebuild it from source instead.',
  'Keep pull requests scoped to one behaviour change with its regression test.',
  'Treat timestamps as UTC in logs and convert only at the display edge.',
  'Prefer explicit error classes over stringly typed thrown values.',
  'Document every environment variable in the README table as it is added.',
  'Delete dead feature flags in the change that removes their code path.',
].map((text, index) => ({
  id: `gmem-${index + 1}`,
  type: index % 2 === 0 ? 'world' : 'observation',
  text,
}))
const docsStore = [
  { id: 'doc-1', context: 'seed', chunk_count: 3, updated_at: '2026-11-27T00:00:00Z', original_text: 'Initial project document' },
  { id: 'survey:codebase-map', context: 'codebase-survey', chunk_count: 5, updated_at: '2026-11-27T01:00:00Z', original_text: '# Codebase Architecture Survey' },
]
const deletedDocs = []
const deletedPages = []
const opsStore = [
  { id: 'op-seed-0', type: 'git_ingest', status: 'completed', updated_at: '2026-11-27T00:00:00Z' },
]
let transientFlakyLeft = 0

const mockServer = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let parsedBody = null
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody)
      } catch {
        parsedBody = null
      }
    }
    serverRequests.push({ method: req.method, pathname: url.pathname, search: url.search, body: parsedBody })

    if (url.pathname === '/flaky-health') {
      if (transientFlakyLeft > 0) {
        transientFlakyLeft -= 1
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end('{"detail":"Service warming up"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"status":"ok"}')
      return
    }

    if (url.pathname === '/auth-rotated') {
      if (req.headers.authorization !== 'Bearer rotated-secret-tok') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end('{"detail":"Invalid token"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }

    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', version: '1.2.0' }))
      return
    }

    const match = /^\/v1\/default\/banks\/([^/]+)(\/.*)$/.exec(url.pathname)
    if (!match) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"detail":"Not found"}')
      return
    }
    const route = match[2]

    if (route === '/' && req.method === 'PUT') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ bank_id: decodeURIComponent(match[1]), created: true }))
      return
    }

    if (route === '/pages/tree') {
      if (url.searchParams.get('fail500')) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"detail":"boom"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        bank_id: decodeURIComponent(match[1]),
        roots: [
          {
            id: 'folder-core',
            kind: 'folder',
            name: 'Core',
            children: pagesStore.map(({ id, name, description }) => ({ id, name, description, kind: 'page' })),
          },
        ],
      }))
      return
    }

    if (route === '/pages/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const limit = Number(url.searchParams.get('limit') ?? 5) || 5
      const ranked = pagesStore
        .map((page) => ({
          ...page,
          score: (page.name.toLowerCase().includes('budget') && q.includes('budget')) || q.includes('tokens') ? 0.92 : 0.4,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        results: ranked.map(({ id, name, path, description, score }) => ({
          id,
          name,
          path,
          snippet: description,
          score,
        })),
      }))
      return
    }

    if (route.startsWith('/pages/') && route !== '/pages/folders' && req.method === 'GET') {
      const pageId = decodeURIComponent(route.slice('/pages/'.length))
      const page = pagesStore.find((entry) => entry.id === pageId)
      if (!page) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"detail":"Page not found"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(page))
      return
    }

    if (route === '/memories/recall' && req.method === 'POST') {
      const recallBank = decodeURIComponent(match[1])
      const results = recallBank.includes('global-test-bank')
        ? globalPreferenceStore
        : [
            { id: 'mem-1', type: 'experience', text: 'Always verify trimToBudget caps before releasing.', context: 'budget' },
            { id: 'mem-2', type: 'world', text: 'Standalone plugin talks directly to /v1/default/banks.', context: 'architecture' },
          ]
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results }))
      return
    }

    if (route === '/reflect' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        text: 'Synthesized reflection: `lib/tokens.js` enforces strict token ceilings across all turns.',
      }))
      return
    }

    if (route === '/memories' && req.method === 'POST') {
      retainedBatches.push(parsedBody)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ operation_id: `op-${retainedBatches.length}`, accepted: true }))
      return
    }

    if (route === '/stats' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        total_nodes: 42,
        total_observations: 18,
        total_links: 65,
        nodes_by_fact_type: { world: 24, experience: 18 },
        pending_operations: 0,
      }))
      return
    }

    if (route === '/operations' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ operations: opsStore }))
      return
    }

    if (route === '/consolidate' && req.method === 'POST') {
      const opId = `op-consolidate-${opsStore.length + 1}`
      opsStore.push({ id: opId, type: 'consolidation', status: 'running', updated_at: new Date().toISOString() })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ operation_id: opId, status: 'accepted' }))
      return
    }

    if (route === '/documents' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ items: docsStore, total: docsStore.length }))
      return
    }

    if (route.startsWith('/documents/') && req.method === 'DELETE') {
      const docId = decodeURIComponent(route.slice('/documents/'.length))
      const idx = docsStore.findIndex((d) => d.id === docId)
      if (idx === -1) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"detail":"Document not found"}')
        return
      }
      docsStore.splice(idx, 1)
      deletedDocs.push(docId)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ deleted: true, id: docId }))
      return
    }

    if (route.startsWith('/pages/') && route !== '/pages/folders' && req.method === 'DELETE') {
      const pageId = decodeURIComponent(route.slice('/pages/'.length))
      const idx = pagesStore.findIndex((p) => p.id === pageId)
      if (idx === -1) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"detail":"Page not found"}')
        return
      }
      pagesStore.splice(idx, 1)
      deletedPages.push(pageId)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ deleted: true, id: pageId }))
      return
    }

    if (route === '/config' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ overrides: {} }))
      return
    }

    if (route === '/pages/folders' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'folder-initiatives', name: parsedBody?.name ?? 'Initiatives' }))
      return
    }

    if (route === '/pages' && req.method === 'POST') {
      const pageName = parsedBody?.name ?? 'Initiative'
      const mintedId = parsedBody?.parent_id
        ? 'kp-initiative-01'
        : `kp-core-${pageName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
      const mintedPath = parsedBody?.parent_id ? `Initiatives/${pageName}` : pageName
      pagesStore.push({
        id: mintedId,
        name: pageName,
        path: mintedPath,
        description: parsedBody?.source_query ?? '',
        content: `Tracking ${pageName}`,
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ page_id: mintedId, id: mintedId }))
      return
    }

    if (route === '/import' && req.method === 'POST') {
      syncedConfigs.push(parsedBody?.bank ?? parsedBody)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ imported: true }))
      return
    }

    if (route === '/config' && (req.method === 'PATCH' || req.method === 'PUT')) {
      syncedConfigs.push(parsedBody)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ updated: true }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"detail":"Unknown route"}')
  })
})

await new Promise((resolveListen) => mockServer.listen(0, '127.0.0.1', resolveListen))
const apiUrl = `http://127.0.0.1:${mockServer.address().port}`
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
  serverMode: 'self-hosted',
  apiUrl,
  apiToken: 'standalone-test-token',
  observationScopes: 'per_source',
}, null, 2))

const { apply } = await import('../index.js')
const { estimateTokens } = await import('../lib/tokens.js')
const { GLOBAL_PREF_CLOSE, GLOBAL_PREF_OPEN, splitGlobalPreferenceBlock } = await import('../lib/envelope.js')

function makeHarness() {
  const handlers = new Map()
  const harness = { handlers, tools: [], commands: [], disposers: [] }
  harness.ctx = {
    on(event, handler, options) {
      if (!handlers.has(event)) handlers.set(event, [])
      const list = handlers.get(event)
      const entry = { handler, prepend: options === true || options?.prepend === true }
      if (entry.prepend) list.unshift(entry)
      else list.push(entry)
      return () => {
        const index = list.indexOf(entry)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') harness.disposers.push(dispose)
      return () => {}
    },
    inject(services, callback) {
      if (services.includes('tools')) {
        callback({ tools: { register(definition) { harness.tools.push(definition) } } })
      }
      if (services.includes('commands')) {
        callback({ commands: { register(definition) { harness.commands.push(definition); return () => {} } } })
      }
      return () => {}
    },
  }
  return harness
}

function waterfall(harness, event, payload, inner) {
  const list = [...(harness.handlers.get(event) ?? [])]
  const run = (index) => (index >= list.length ? inner() : list[index].handler(payload, () => run(index + 1)))
  return run(0)
}

const SOURCE_KIND = 'plugin:hindsight'

function injectedText(messages, label) {
  const found = messages.filter((message) => message?.source?.kind === SOURCE_KIND)
  assert.equal(found.length, 1, `${label}: injected exactly one memory message`)
  const joined = found[0].content.map((block) => block.text ?? '').join('\n')
  assert.ok(joined.trim().length > 0, `${label}: injected recall has text`)
  return joined
}

try {
  // 1. Standalone activation WITHOUT @vectorize-io/hindsight-coding-agents
  const cap = 350
  const standalone = makeHarness()
  apply(standalone.ctx, {
    autoTune: true,
    maxInjectTokens: cap,
    budgetPolicy: 'adaptive',
    budgetTiers: { light: 140, normal: 250, deep: cap },
    viewPolicy: 'budgeted',
    verifyReminder: true,
    repeatPolicy: 'skip',
    // Cross-project preference bank governance: a hard ceiling on the block and
    // a share of the chosen tier. 50% of the deep 350-token tier is 175, so the
    // 120-token ceiling is what binds and the assertion can name the number.
    globalBankMaxTokens: 120,
    globalBankMaxSharePct: 50,
  })

  // Verify all 12 tools are registered in standalone mode (tuner first)
  assert.deepEqual(
    standalone.tools.map((t) => t.name),
    [
      'hindsight_tuner',
      'hindsight_search_pages',
      'hindsight_list_pages',
      'hindsight_read_page',
      'hindsight_recall',
      'hindsight_reflect',
      'hindsight_sync_status',
      'hindsight_diagnose',
      'hindsight_retain',
      'hindsight_ingest_document',
      'hindsight_capture_initiative',
      'hindsight_survey_codebase',
      'hindsight_fact',
    ],
    'standalone mode registers tuner + all 12 native Hindsight tools',
  )

  const standaloneEvents = []
  const sessionHeader = { id: 'standalone-1', cwd: repoDir, origin: 'main' }
  const session = { header: sessionHeader, snapshotEvents: () => standaloneEvents }
  for (const entry of [...(standalone.handlers.get('agent/created') ?? [])]) {
    entry.handler({ agent: { session }, source: 'startup' })
  }
  await waitFor(() => JSON.parse(readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8')).autoInject === 'pages', {
    label: 'standalone agent/created auto-tune write',
  })

  // 2. Built-in pages auto-injection + Budgeted View + verifyReminder + cap
  const userTurn1 = {
    id: 'u1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Fix trimToBudget in lib/tokens.js so budget ceiling holds' }],
  }
  const decision1 = await waterfall(standalone, 'agent/pre-step', { agent: { session }, step: 1 }, async () => ({
    kind: 'enter',
    messages: [userTurn1],
  }))
  const text1 = injectedText(decision1.messages, 'standalone pages turn 1')
  assert.ok(estimateTokens(text1) <= cap, `standalone pages turn within cap (${estimateTokens(text1)} <= ${cap})`)
  assert.ok(text1.includes('[Hindsight historical memory'), 'verifyReminder wraps built-in recall')
  assert.ok(text1.includes('[snapshot #1 — supersedes'), 'snapshot #1 present')
  assert.ok(text1.includes('lib/tokens.js'), 'built-in pages + budgetedView kept task-relevant page')
  assert.ok(text1.includes('[end of Hindsight memory'), 'envelope closed cleanly')

  // Record in log and verify compaction re-injection works on built-in lane too
  standaloneEvents.push({ type: 'user/message', seq: 1, data: { source: { kind: SOURCE_KIND }, content: [{ type: 'text', text: text1 }] } })
  standaloneEvents.push({ type: 'compaction/summary', seq: 2, data: { shadowedSeqs: [1] } })
  const decisionCompact = await waterfall(standalone, 'agent/pre-step', { agent: { session }, step: 1 }, async () => ({
    kind: 'enter',
    messages: [{ id: 'u-empty-check', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }],
  }))
  const compactText = injectedText(decisionCompact.messages, 'standalone compaction re-entry')
  assert.ok(compactText.includes('memory re-injected after context compaction'), 'compaction re-injects built-in memory')
  assert.ok(compactText.includes('[snapshot #2 — supersedes'), 're-entry advances snapshot to #2')
  assert.ok(estimateTokens(compactText) <= cap, 'compaction re-entry stays under cap')

  // 3. All 6 native tools + /hindsight command work against mock server
  const exec = { agent: { session } }
  const callTool = (toolName, args) => standalone.tools.find((t) => t.name === toolName).execute(args, exec)

  const searchOut = await callTool('hindsight_search_pages', { query: 'budget tokens', limit: 2 })
  assert.match(searchOut, /\[page-budget-02\]/, 'hindsight_search_pages returns matching page')

  const listOut = await callTool('hindsight_list_pages', {})
  assert.match(listOut, /Core\/Architecture Overview/, 'hindsight_list_pages flattens tree')

  const readOut = await callTool('hindsight_read_page', { id: 'page-budget-02' })
  assert.match(readOut, /# Budget Accounting \(pageId: page-budget-02\)/, 'hindsight_read_page fetches body')

  const readByPageIdOut = await callTool('hindsight_read_page', { page_id: 'page-budget-02' })
  assert.match(readByPageIdOut, /# Budget Accounting \(pageId: page-budget-02\)/, 'hindsight_read_page accepts page_id alias')

  const recallOut = await callTool('hindsight_recall', { query: 'token ceiling' })
  assert.match(recallOut, /Always verify trimToBudget caps/, 'hindsight_recall returns facts')

  const reflectOut = await callTool('hindsight_reflect', { query: 'How is budget enforced?' })
  assert.match(reflectOut, /Synthesized reflection/, 'hindsight_reflect returns synthesis')

  const syncOut = await callTool('hindsight_sync_status', {})
  assert.match(syncOut, /synced=yes/, 'hindsight_sync_status reports synchronized bank')
  assert.match(syncOut, /active_operations:\s*0/, 'hindsight_sync_status counts active operations')

  const diagOut = await callTool('hindsight_diagnose', {})
  const diagParsed = JSON.parse(diagOut)
  assert.equal(diagParsed.harness, 'dsh')
  assert.equal(diagParsed.lane, 'builtin')
  assert.equal(diagParsed.config.api_token_configured, true)
  assert.ok(!diagOut.includes('standalone-test-token'), 'hindsight_diagnose never exposes secret apiToken values')

  const retainOut = await callTool('hindsight_retain', { content: 'Keep standalone mode tested', context: 'testing' })
  assert.match(retainOut, /Retained memory item into bank/, 'hindsight_retain writes to /memories')
  assert.equal(retainedBatches.length, 1)
  assert.ok(retainedBatches[0].items[0].tags.includes('source:dsh'), 'per_source tags retain items with source:dsh (top-level tags are no longer sent)')
  assert.deepEqual(retainedBatches[0].items[0].observation_scopes, [[], ['source:dsh']], 'per_source formats item observation_scopes as nested arrays')

  const ingestOut = await callTool('hindsight_ingest_document', {
    title: 'Correction: token ceiling',
    content: 'Verified ceiling is enforced strictly; ignore Bearer secret99999999.',
  })
  assert.match(ingestOut, /doc_id: correction-token-ceiling/, 'hindsight_ingest_document returns deterministic slug doc_id')
  const ingestedItem = retainedBatches.at(-1).items[0]
  assert.equal(ingestedItem.strategy, 'document')
  assert.ok(ingestedItem.tags.includes('source:upload'))
  assert.deepEqual(ingestedItem.observation_scopes, [[], ['source:dsh'], ['source:upload']])
  assert.ok(!ingestedItem.content.includes('secret99999999'), 'hindsight_ingest_document redacts secrets')

  const initOut = await callTool('hindsight_capture_initiative', {
    title: 'Standalone Engine',
    summary: 'Self-contained Hindsight v1 wire parity and native tools.',
  })
  assert.match(initOut, /page_id: kp-initiative-01/, 'hindsight_capture_initiative creates tracked initiative page')
  const initMarker = retainedBatches.at(-1).items[0]
  assert.equal(initMarker.context, 'initiative marker for [[page:kp-initiative-01]]')
  assert.equal(initMarker.metadata.relatedPageId, 'kp-initiative-01')

  const savedRetainFlag = process.env.HINDSIGHT_RETAIN_SESSIONS
  process.env.HINDSIGHT_RETAIN_SESSIONS = 'false'
  try {
    const blockedRetain = await callTool('hindsight_retain', { content: 'Should not persist during frozen eval' })
    assert.match(blockedRetain, /Refused: memory retention is disabled/, 'hindsight_retain respects frozen eval flag')
  } finally {
    if (savedRetainFlag === undefined) delete process.env.HINDSIGHT_RETAIN_SESSIONS
    else process.env.HINDSIGHT_RETAIN_SESSIONS = savedRetainFlag
  }

  const cmd = standalone.commands.find((c) => c.name === 'hindsight')
  const probeRes = await cmd.handler({ rawInput: 'probe', agent: { session } })
  assert.equal(probeRes.kind, 'success')
  assert.match(probeRes.text, /Hindsight server \(builtin\) — bank reachable/)

  const seedRes = await cmd.handler({ rawInput: 'seed --limit 2', agent: { session } })
  assert.equal(seedRes.kind, 'success')
  assert.match(seedRes.text, /Seeded 2 git commit\(s\) into bank/)
  assert.equal(retainedBatches.length, 4, 'seed sent 2 commits to /memories after retain, ingest, and initiative')
  assert.equal(retainedBatches[3].items.length, 2)
  assert.equal(retainedBatches[3].items[0].strategy, 'git')

  const initCmdRes = await cmd.handler({ rawInput: 'init --limit 2', agent: { session } })
  assert.equal(initCmdRes.kind, 'success')
  assert.match(initCmdRes.text, /created 4 core page\(s\)/, '/hindsight init bootstraps missing core coding pages')
  assert.match(initCmdRes.text, /seeded 2 git commit\(s\)/, '/hindsight init seeds recent git history')
  assert.equal(pagesStore.length, 7, 'init added 4 core pages on top of initial 2 + 1 initiative page')

  const initIdempotentRes = await cmd.handler({ rawInput: 'init --limit 1', agent: { session } })
  assert.equal(initIdempotentRes.kind, 'success')
  assert.match(initIdempotentRes.text, /core pages already present/, 'second /hindsight init is idempotent for core pages')
  assert.equal(pagesStore.length, 7, 'idempotent init does not duplicate core pages')

  const batchesBeforeSyncNoop = retainedBatches.length
  const syncNoopRes = await cmd.handler({ rawInput: 'sync', agent: { session } })
  assert.equal(syncNoopRes.kind, 'success')
  assert.match(syncNoopRes.text, /git up to date · synced=yes/, '/hindsight sync skips redundant git seeding when HEAD unchanged')
  assert.equal(retainedBatches.length, batchesBeforeSyncNoop, 'sync did not re-send unchanged commits')

  writeFileSync(join(repoDir, 'sync-note.js'), 'export const synced = true\n')
  execFileSync('git', [...gitAuthor, 'add', 'sync-note.js'], { cwd: repoDir, stdio: 'ignore', windowsHide: true })
  execFileSync('git', [...gitAuthor, 'commit', '-q', '-m', 'feat: add sync-note for incremental sync test'], { cwd: repoDir, stdio: 'ignore', windowsHide: true })
  const syncNewRes = await cmd.handler({ rawInput: 'sync --limit 5', agent: { session } })
  assert.equal(syncNewRes.kind, 'success')
  assert.match(syncNewRes.text, /seeded 1 new commit\(s\) · synced=yes/, '/hindsight sync retains only newly added commit since lastGitSha')
  assert.equal(retainedBatches.length, batchesBeforeSyncNoop + 1)
  assert.equal(retainedBatches.at(-1).items.length, 1, 'incremental /hindsight sync sent only 1 new commit')
  assert.ok(retainedBatches.at(-1).items[0].content.includes('sync-note'), 'new commit subject captured in incremental sync')

  const syncJsonRes = await cmd.handler({ rawInput: 'sync --json', agent: { session } })
  assert.equal(syncJsonRes.kind, 'success')
  const syncJson = JSON.parse(syncJsonRes.text)
  assert.equal(syncJson.git.status, 'up-to-date')
  assert.equal(syncJson.sync.synced, true)

  const surveyPreviewTool = await callTool('hindsight_survey_codebase', { dry_run: true })
  assert.match(surveyPreviewTool, /# Codebase Architecture Survey:/, 'hindsight_survey_codebase dry_run builds local markdown')
  assert.match(surveyPreviewTool, /`tokens\.js`/, 'survey indexes repo files offline')

  const surveyToolRes = await callTool('hindsight_survey_codebase', {})
  assert.match(surveyToolRes, /doc_id: survey:codebase-map/, 'hindsight_survey_codebase ingests static survey')
  assert.equal(retainedBatches.at(-1).items[0].document_id, 'survey:codebase-map')

  const surveyCmdDry = await cmd.handler({ rawInput: 'survey --dry-run --json', agent: { session } })
  assert.equal(surveyCmdDry.kind, 'success')
  assert.ok(JSON.parse(surveyCmdDry.text).fileCount >= 2)

  const surveyCmdLive = await cmd.handler({ rawInput: 'survey', agent: { session } })
  assert.equal(surveyCmdLive.kind, 'success')
  assert.match(surveyCmdLive.text, /Surveyed \d+ file\(s\)/)

  const statusText = await callTool('hindsight_tuner', { action: 'status' })
  assert.match(statusText, /lane\s+built-in Hindsight engine \(standalone · tools on\)/)
  assert.match(statusText, /sync\s+git [0-9a-f]{7}/, '/hindsight status surfaces git sync watermark')
  assert.match(statusText, /activity 24h \(built-in\):/)

  const diagAfterSync = JSON.parse(await callTool('hindsight_diagnose', {}))
  assert.match(diagAfterSync.sync_state?.lastGitSha ?? '', /^[0-9a-f]{40}$/, 'hindsight_diagnose includes sync_state.lastGitSha')

  // Portable bank snapshot export & import into another bank (no third-party CLI)
  const snapshotPath = join(scratch, 'exported-bank.json')
  const exportRes = await cmd.handler({ rawInput: `export ${snapshotPath}`, agent: { session } })
  assert.equal(exportRes.kind, 'success')
  assert.match(exportRes.text, /Exported \d+ page\(s\) from bank/)
  const exportedJson = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  assert.equal(exportedJson.format, 'dsh-hindsight-tuner/bank-snapshot@1')
  assert.ok(!readFileSync(snapshotPath, 'utf8').includes('standalone-test-token'), 'snapshot never leaks apiToken')
  assert.ok(exportedJson.pages.length >= 2)

  const prevBankEnv = process.env.HINDSIGHT_BANK_ID
  process.env.HINDSIGHT_BANK_ID = 'restored-bank'
  const batchesBeforeImport = retainedBatches.length
  try {
    const importRes = await cmd.handler({ rawInput: `import ${snapshotPath} --json`, agent: { session } })
    assert.equal(importRes.kind, 'success')
    const importInfo = JSON.parse(importRes.text)
    assert.equal(importInfo.ok, true)
    assert.equal(importInfo.bank, 'restored-bank')
    assert.ok(importInfo.retainedPages >= 2, 'snapshot import restores non-empty pages')
    assert.ok(retainedBatches.length > batchesBeforeImport)
  } finally {
    if (prevBankEnv === undefined) delete process.env.HINDSIGHT_BANK_ID
    else process.env.HINDSIGHT_BANK_ID = prevBankEnv
  }

  // /hindsight daemon status + remote guard
  const daemonStatusRes = await cmd.handler({ rawInput: 'daemon status', agent: { session } })
  assert.equal(daemonStatusRes.kind, 'success')
  assert.match(daemonStatusRes.text, /Hindsight daemon running/)

  const prevModeUrl = readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8')
  try {
    writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
      serverMode: 'self-hosted',
      apiUrl: 'https://remote.example.invalid:9077',
    }, null, 2))
    const refusedRemote = await cmd.handler({ rawInput: 'daemon stop', agent: { session } })
    assert.equal(refusedRemote.kind, 'error')
    assert.match(refusedRemote.text, /only manages local daemon servers/)
  } finally {
    writeFileSync(process.env.HINDSIGHT_CONFIG, prevModeUrl)
  }

  const suggestText = await callTool('hindsight_tuner', { action: 'suggest' })
  assert.match(suggestText, /observed recall ~/)

  // 4. Built-in recall and reflect auto-injection modes (file overrides env in effectiveConfig)
  const savedCfgText = readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8')
  const parsedCfg = JSON.parse(savedCfgText)
  try {
    writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({ ...parsedCfg, autoInject: 'recall' }, null, 2))
    const recallTurn = await waterfall(standalone, 'agent/pre-step', {
      agent: { session: { header: { id: 'mode-recall', cwd: repoDir, origin: 'main' } } },
    }, async () => ({ kind: 'enter', messages: [userTurn1] }))
    assert.ok(injectedText(recallTurn.messages, 'recall mode').includes('Always verify trimToBudget caps'))

    writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({ ...parsedCfg, autoInject: 'reflect' }, null, 2))
    const reflectTurn = await waterfall(standalone, 'agent/pre-step', {
      agent: { session: { header: { id: 'mode-reflect', cwd: repoDir, origin: 'main' } } },
    }, async () => ({ kind: 'enter', messages: [userTurn1] }))
    assert.ok(injectedText(reflectTurn.messages, 'reflect mode').includes('Synthesized reflection'))
  } finally {
    writeFileSync(process.env.HINDSIGHT_CONFIG, savedCfgText)
  }

  // 5. Coexistence guard: if another hook already injected plugin:hindsight, do NOT double-inject
  const requestsBefore = serverRequests.length
  const preInjected = Array.from({ length: 120 }, (_, i) => `- existing external recall line ${i} with detail`).join('\n')
  const coexDecision = await waterfall(standalone, 'agent/pre-step', {
    agent: { session: { header: { id: 'coexist', cwd: repoDir, origin: 'main' } } },
  }, async () => ({
    kind: 'enter',
    messages: [
      userTurn1,
      { id: 'ext-msg', role: 'user', source: { kind: SOURCE_KIND, form: 'recall' }, content: [{ type: 'text', text: preInjected }] },
    ],
  }))
  const coexText = injectedText(coexDecision.messages, 'coexistence turn')
  assert.ok(estimateTokens(coexText) <= cap, 'coexistence still enforces cap')
  assert.equal(serverRequests.length, requestsBefore, 'built-in lane did not hit server when recall was already injected')

  // 6. Client caching, singleflight GET deduplication, and transient 503 retry
  const { requestHindsight, invalidatePagesCache } = await import('../lib/http-client.js')
  invalidatePagesCache()
  const beforeCacheReads = serverRequests.filter((r) => r.pathname.endsWith('/pages/page-budget-02')).length
  await callTool('hindsight_read_page', { id: 'page-budget-02' })
  await callTool('hindsight_read_page', { id: 'page-budget-02' })
  const afterCacheReads = serverRequests.filter((r) => r.pathname.endsWith('/pages/page-budget-02')).length
  assert.equal(afterCacheReads - beforeCacheReads, 1, 'second readPage call is served from pageContentCache')

  // Concurrent identical GETs share a single in-flight request, and transient 503 retries once
  transientFlakyLeft = 1
  const flakyBefore = serverRequests.filter((r) => r.pathname === '/flaky-health').length
  const [f1, f2] = await Promise.all([
    requestHindsight({ apiUrl, path: '/flaky-health', timeoutMs: 2000 }),
    requestHindsight({ apiUrl, path: '/flaky-health', timeoutMs: 2000 }),
  ])
  assert.equal(f1.ok, true, 'transient 503 recovered on retry')
  assert.equal(f2.ok, true, 'singleflight caller shared the recovered response')
  const flakyAfter = serverRequests.filter((r) => r.pathname === '/flaky-health').length
  assert.equal(flakyAfter - flakyBefore, 2, 'singleflight + 1 retry issued exactly 2 HTTP calls total across 2 concurrent callers')

  // Live 401 credential refresh via tokenProvider
  const rotatedRes = await requestHindsight({
    apiUrl,
    apiToken: 'stale-token-001',
    tokenProvider: () => 'rotated-secret-tok',
    path: '/auth-rotated',
    timeoutMs: 2000,
  })
  assert.equal(rotatedRes.ok, true, 'requestHindsight replays once with refreshed token on 401')

  // 7. Extended /hindsight slash commands (pages, recall, retain + cache invalidation + secret redaction)
  const cmdPagesTree = await cmd.handler({ rawInput: 'pages', agent: { session } })
  assert.equal(cmdPagesTree.kind, 'success')
  assert.match(cmdPagesTree.text, /Pages tree for/)

  const cmdPagesSearch = await cmd.handler({ rawInput: 'pages budget --limit 1', agent: { session } })
  assert.equal(cmdPagesSearch.kind, 'success')
  assert.match(cmdPagesSearch.text, /\[page-budget-02\]/)

  const cmdReadPage = await cmd.handler({ rawInput: 'read Budget Accounting', agent: { session } })
  assert.equal(cmdReadPage.kind, 'success')
  assert.match(cmdReadPage.text, /# Budget Accounting \(pageId: page-budget-02\)/)
  assert.match(cmdReadPage.text, /trimToBudget/)

  const cmdReadJson = await cmd.handler({ rawInput: 'read page-budget-02 --json', agent: { session } })
  assert.equal(cmdReadJson.kind, 'success')
  assert.equal(JSON.parse(cmdReadJson.text).id, 'page-budget-02')

  const cmdRecall = await cmd.handler({ rawInput: 'recall token ceiling --limit 1', agent: { session } })
  assert.equal(cmdRecall.kind, 'success')
  assert.match(cmdRecall.text, /Always verify trimToBudget caps/)

  const cmdReflect = await cmd.handler({ rawInput: 'reflect How is budget enforced?', agent: { session } })
  assert.equal(cmdReflect.kind, 'success')
  assert.match(cmdReflect.text, /Synthesized reflection/)

  const cmdStats = await cmd.handler({ rawInput: 'stats', agent: { session } })
  assert.equal(cmdStats.kind, 'success')
  assert.match(cmdStats.text, /memories nodes 42 · observations 18 · links 65/)
  assert.match(cmdStats.text, /pages\s+7 page\(s\)/)

  const cmdStatsJson = await cmd.handler({ rawInput: 'stats --json', agent: { session } })
  assert.equal(cmdStatsJson.kind, 'success')
  assert.equal(JSON.parse(cmdStatsJson.text).stats.total_nodes, 42)

  const cmdRetain = await cmd.handler({
    rawInput: 'retain Verified ceiling check with token Bearer supersecret12345',
    agent: { session },
  })
  assert.equal(cmdRetain.kind, 'success')
  assert.match(cmdRetain.text, /Retained memory item/)
  const manualItem = retainedBatches.at(-1).items[0]
  assert.ok(!manualItem.content.includes('supersecret12345'), '/hindsight retain redacts secrets')
  assert.ok(manualItem.content.includes('Bearer [REDACTED]'))

  // Retain invalidated pageContentCache, so reading page-budget-02 hits server again
  const beforeInvalidatedRead = serverRequests.filter((r) => r.pathname.endsWith('/pages/page-budget-02')).length
  await callTool('hindsight_read_page', { id: 'page-budget-02' })
  const afterInvalidatedRead = serverRequests.filter((r) => r.pathname.endsWith('/pages/page-budget-02')).length
  assert.equal(afterInvalidatedRead - beforeInvalidatedRead, 1, 'retain invalidated pageContentCache')

  // /hindsight docs and /hindsight forget (slash-command-only bank document/page pruning)
  const docsAll = await cmd.handler({ rawInput: 'docs --json', agent: { session } })
  assert.equal(docsAll.kind, 'success')
  assert.equal(JSON.parse(docsAll.text).documents.length, 2, '/hindsight docs lists bank documents')

  const docsSurvey = await cmd.handler({ rawInput: 'docs survey', agent: { session } })
  assert.equal(docsSurvey.kind, 'success')
  assert.match(docsSurvey.text, /\[survey:codebase-map\]/, '/hindsight docs filters by query')

  const forgetDoc = await cmd.handler({ rawInput: 'forget survey:codebase-map --json', agent: { session } })
  assert.equal(forgetDoc.kind, 'success')
  assert.deepEqual(JSON.parse(forgetDoc.text), {
    bank: JSON.parse(docsAll.text).bank,
    kind: 'document',
    id: 'survey:codebase-map',
    deleted: true,
  })
  assert.ok(deletedDocs.includes('survey:codebase-map'), '/hindsight forget issued DELETE /documents/:id')

  const forgetPage = await cmd.handler({ rawInput: 'forget page:kp-initiative-01 --json', agent: { session } })
  assert.equal(forgetPage.kind, 'success')
  assert.equal(JSON.parse(forgetPage.text).kind, 'page')
  assert.ok(deletedPages.includes('kp-initiative-01'), '/hindsight forget page:<id> issued DELETE /pages/:id')

  // /hindsight consolidate and /hindsight ops manage server consolidation without external admin tools
  const consolidateRes = await cmd.handler({ rawInput: 'consolidate --json', agent: { session } })
  assert.equal(consolidateRes.kind, 'success')
  const consolidatePayload = JSON.parse(consolidateRes.text)
  assert.equal(consolidatePayload.consolidated, true)
  assert.match(consolidatePayload.operationId, /^op-consolidate-/)

  const opsAllRes = await cmd.handler({ rawInput: 'ops --json', agent: { session } })
  assert.equal(opsAllRes.kind, 'success')
  const opsAll = JSON.parse(opsAllRes.text)
  assert.equal(opsAll.activeCount, 1)
  assert.equal(opsAll.total, 2)

  const opsActiveRes = await cmd.handler({ rawInput: 'ops active', agent: { session } })
  assert.equal(opsActiveRes.kind, 'success')
  assert.match(opsActiveRes.text, /consolidation · running/)

  // /hindsight config inspects, validates, updates, masks secrets, and unsets keys without touching state.json
  const savedCfgForCli = readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8')
  const { tunerState } = await import('../lib/config-file.js')
  const statePathBeforeCfg = tunerState().path
  const stateRawBeforeCfg = existsSync(statePathBeforeCfg) ? readFileSync(statePathBeforeCfg, 'utf8') : null
  try {
    const cfgInspect = await cmd.handler({ rawInput: 'config --json', agent: { session } })
    assert.equal(cfgInspect.kind, 'success')
    assert.equal(JSON.parse(cfgInspect.text).fileConfig.apiToken, '***', '/hindsight config masks apiToken')

    const cfgSetLimit = await cmd.handler({ rawInput: 'config pageSearchLimit 9 --json', agent: { session } })
    assert.equal(cfgSetLimit.kind, 'success')
    assert.equal(JSON.parse(cfgSetLimit.text).value, 9)
    assert.equal(JSON.parse(readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8')).pageSearchLimit, 9)

    const cfgGetSingle = await cmd.handler({ rawInput: 'config pageSearchLimit', agent: { session } })
    assert.equal(cfgGetSingle.kind, 'success')
    assert.match(cfgGetSingle.text, /pageSearchLimit: file=9/)

    const cfgSetSecret = await cmd.handler({ rawInput: 'config apiToken rotated-cli-secret-99 --json', agent: { session } })
    assert.equal(cfgSetSecret.kind, 'success')
    assert.equal(JSON.parse(cfgSetSecret.text).value, '***', 'apiToken write masks value in CLI output')
    assert.equal(JSON.parse(readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8')).apiToken, 'rotated-cli-secret-99')

    const cfgUnsetLimit = await cmd.handler({ rawInput: 'config pageSearchLimit --unset --json', agent: { session } })
    assert.equal(cfgUnsetLimit.kind, 'success')
    assert.equal(JSON.parse(cfgUnsetLimit.text).changed, true)
    assert.equal('pageSearchLimit' in JSON.parse(readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8')), false)

    const cfgInvalidKey = await cmd.handler({ rawInput: 'config autoInjcet recall', agent: { session } })
    assert.equal(cfgInvalidKey.kind, 'error', 'typo key refused by /hindsight config')
    assert.match(cfgInvalidKey.text, /unknown config key/)

    const cfgInvalidRange = await cmd.handler({ rawInput: 'config pageSearchLimit 99999', agent: { session } })
    assert.equal(cfgInvalidRange.kind, 'error', 'out-of-range value refused by /hindsight config')

    if (stateRawBeforeCfg === null) {
      assert.equal(existsSync(statePathBeforeCfg), false, '/hindsight config never creates state.json')
    } else {
      assert.equal(readFileSync(statePathBeforeCfg, 'utf8'), stateRawBeforeCfg, '/hindsight config never mutates state.json')
    }
  } finally {
    writeFileSync(process.env.HINDSIGHT_CONFIG, savedCfgForCli)
  }

  // 8. Automatic standalone session turn retention (real DSH nested event shape, agent/turn-stopping, inheritedEventCount, redaction)
  const batchesBeforeSession = retainedBatches.length
  const dshSession = {
    header: { id: 'dsh-live-1', cwd: repoDir, origin: 'main' },
    inheritedEventCount: 1,
    snapshotEvents: () => [
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inherited parent event that must be skipped' }] } },
      {
        type: 'user/message',
        seq: 10,
        time: 1732500000000,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: '[Hindsight historical memory — old]\n\nDebug token sk-proj-1234567890abcdefghij in lib/tokens.js' }],
        },
      },
      {
        type: 'tool/call',
        seq: 11,
        data: { name: 'edit_file', arguments: '{"Path":"lib/tokens.js"}' },
      },
      {
        type: 'assistant/message',
        seq: 12,
        time: 1732500005000,
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Fixed trimToBudget boundary handling and removed Bearer secret-session-tok99.' }],
          },
        },
      },
    ],
  }
  for (const entry of [...(standalone.handlers.get('agent/turn-stopping') ?? [])]) {
    entry.handler({ agent: { session: dshSession } })
  }
  await waitFor(() => retainedBatches.length === batchesBeforeSession + 1, {
    label: 'automatic standalone session turn retention via agent/turn-stopping',
  })
  const autoRetained = retainedBatches.at(-1)
  const autoTags = autoRetained.items[0].tags
  assert.ok(autoTags.includes('source:session'), 'session retention tagged with source:session')
  assert.ok(autoTags.includes('source:chat'), 'session retention tagged with source:chat')
  assert.ok(autoTags.includes('source:dsh'), 'session retention tagged with source:dsh under per_source')
  assert.ok(autoTags.includes('harness:dsh'), 'session retention tagged with harness:dsh')
  assert.equal(autoRetained.tags, undefined, 'session retention keeps tags on the item, not the request')
  assert.equal(autoRetained.items[0].document_id, 'dsh:dsh-live-1:10-12')
  assert.equal(autoRetained.items[0].strategy, 'conversation')
  assert.equal(autoRetained.items[0].timestamp, new Date(1732500000000).toISOString())
  assert.ok(autoRetained.items[0].content.includes('[tool: edit_file]'), 'tool/call events captured in Actions')
  assert.ok(!autoRetained.items[0].content.includes('Inherited parent event'), 'inheritedEventCount skipped parent events')
  assert.ok(!autoRetained.items[0].content.includes('sk-proj-1234567890abcdefghij'), 'session retention scrubbed sk-* secret')
  assert.ok(!autoRetained.items[0].content.includes('secret-session-tok99'), 'session retention scrubbed Bearer token')
  assert.ok(autoRetained.items[0].content.includes('[REDACTED_KEY]'))

  // Firing turn-stopping again with no new assistant events is a no-op
  for (const entry of [...(standalone.handlers.get('agent/turn-stopping') ?? [])]) {
    entry.handler({ agent: { session: dshSession } })
  }
  assert.equal(retainedBatches.length, batchesBeforeSession + 1, 'watermark prevents duplicate session retain')

  // Frozen eval flag suppresses automatic session retention and advances watermark safely
  const prevRetainEnv = process.env.HINDSIGHT_RETAIN_SESSIONS
  process.env.HINDSIGHT_RETAIN_SESSIONS = 'false'
  try {
    const frozenSession = {
      header: { id: 'standalone-frozen', cwd: repoDir, origin: 'main' },
      snapshotEvents: () => [
        { type: 'user/message', seq: 14, data: { source: { kind: 'user' }, content: 'Frozen eval prompt that must never persist' } },
        { type: 'assistant/message', seq: 15, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Frozen eval answer that must never persist' }] } } },
      ],
    }
    for (const entry of [...(standalone.handlers.get('agent/turn-stopping') ?? [])]) {
      entry.handler({ agent: { session: frozenSession } })
    }
    assert.equal(retainedBatches.length, batchesBeforeSession + 1, 'HINDSIGHT_RETAIN_SESSIONS=false blocks auto session retain')
  } finally {
    if (prevRetainEnv === undefined) delete process.env.HINDSIGHT_RETAIN_SESSIONS
    else process.env.HINDSIGHT_RETAIN_SESSIONS = prevRetainEnv
  }

  // 9. manageBankConfig sync, toolGuideExtra injection, and standalone `daemon` auto-wake
  const baseCfg = JSON.parse(readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8'))
  try {
    writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
      ...baseCfg,
      autoInject: 'recall',
      manageBankConfig: true,
      pageTriggerType: 'threshold',
      toolGuideExtra: 'Extra guide: prefer pageId anchors.',
    }, null, 2))
    const syncedBefore = syncedConfigs.length
    const syncTurn = await waterfall(standalone, 'agent/pre-step', {
      agent: { session: { header: { id: 'sync-cfg-session', cwd: repoDir, origin: 'main' } } },
    }, async () => ({ kind: 'enter', messages: [userTurn1] }))
    const syncText = injectedText(syncTurn.messages, 'manageBankConfig + toolGuideExtra turn')
    assert.ok(syncText.includes('Extra guide: prefer pageId anchors.'), 'toolGuideExtra appended on first turn')
    await waitFor(() => syncedConfigs.length === syncedBefore + 1, { label: 'manageBankConfig PATCH /config' })
    assert.equal(syncedConfigs.at(-1).observation_scopes, 'per_source')
    assert.deepEqual(
      syncedConfigs.at(-1).page_default_trigger,
      { refresh_after_consolidation: true },
      'pageTriggerType=threshold maps to the bank page_default_trigger (Hindsight 1.x has no page_trigger_type)',
    )

    // `/hindsight retain --global` must reach the configured global bank, not the
    // project bank, and reject the flag on actions that cannot use it.
    const globalCfg = JSON.parse(readFileSync(process.env.HINDSIGHT_CONFIG, 'utf8'))
    try {
      writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
        ...globalCfg,
        globalBankId: 'coding-agent::global-test-bank',
        globalBankRecall: true,
        // One shared config can tighten the request ceiling; the lane must send
        // this as the recall max_tokens instead of the old hardcoded 600.
        globalBankMaxTokens: 100,
      }, null, 2))
      const globalRetain = await cmd.handler({ rawInput: 'retain --global Shared team convention: verify before acting', agent: { session } })
      assert.equal(globalRetain.kind, 'success', `/hindsight retain --global succeeds: ${globalRetain.text}`)
      const globalMemories = serverRequests.filter((entry) => entry.pathname.endsWith('/memories') && entry.pathname.includes('global-test-bank'))
      assert.equal(globalMemories.length, 1, 'retain --global posts to the global bank')
      const globalItem = globalMemories[0].body.items[0]
      assert.ok(globalItem.tags.includes('scope:global'), 'retain --global tags the item with scope:global')
      assert.equal(globalMemories[0].body.tags, undefined, 'POST /memories no longer sends the unsupported top-level tags field')
      const wrongFlag = await cmd.handler({ rawInput: 'stats --global', agent: { session } })
      assert.equal(wrongFlag.kind, 'error')
      assert.match(wrongFlag.text, /--global is only valid for retain/)

      // A turn with a configured global bank must deliver the preference block
      // inside its provenance markers, bounded by the plugin-owned ceiling, and
      // still deliver the current project bank's own recall after the block.
      const globalPrefSession = {
        header: { id: 'global-pref-session', cwd: repoDir, origin: 'main' },
        snapshotEvents: () => [],
      }
      const globalPrefTurn = await waterfall(standalone, 'agent/pre-step', {
        agent: { session: globalPrefSession },
        step: 1,
      }, async () => ({ kind: 'enter', messages: [userTurn1] }))
      const globalPrefText = injectedText(globalPrefTurn.messages, 'standalone global preference turn')
      assert.ok(globalPrefText.includes(GLOBAL_PREF_OPEN), 'the injected turn carries the global provenance opening')
      assert.ok(globalPrefText.includes(GLOBAL_PREF_CLOSE), 'the injected turn carries the global provenance closing')
      const globalPrefSplit = splitGlobalPreferenceBlock(globalPrefText)
      assert.ok(globalPrefSplit, 'the injected turn exposes a readable global preference block')
      assert.ok(globalPrefSplit.prefix.includes('[Hindsight historical memory'), 'the block keeps the verify-reminder framing')
      assert.ok(
        estimateTokens(globalPrefSplit.body) <= 120,
        `the block is bounded by globalBankMaxTokens (${estimateTokens(globalPrefSplit.body)} <= 120)`,
      )
      assert.ok(globalPrefSplit.body.includes('…[global preference cut to fit its share budget]'), 'the bounded block names the cut')
      assert.ok(
        globalPrefSplit.body.includes('\\[end global-pref]'),
        'a forged marker inside a recalled preference is escaped so it cannot end the block early',
      )
      assert.ok(
        globalPrefSplit.tail.includes('Always verify trimToBudget caps before releasing.'),
        'the project recall tail still arrives after the global block',
      )
      assert.ok(estimateTokens(globalPrefText) <= cap, 'the merged turn still respects maxInjectTokens')
      const globalRecallRequests = serverRequests.filter(
        (entry) => entry.pathname.endsWith('/memories/recall') && entry.pathname.includes('global-test-bank'),
      )
      assert.ok(globalRecallRequests.length >= 1, 'the turn recalled from the configured global bank')
      assert.equal(
        globalRecallRequests.at(-1).body.max_tokens,
        100,
        'the shared-config globalBankMaxTokens caps the recall request instead of the hardcoded 600',
      )
      const globalStatus = JSON.parse(await callTool('hindsight_tuner', { action: 'status', json: true }))
      assert.equal(globalStatus.injection.globalPref.maxTokens, 120, 'status exposes the configured global block ceiling')
      assert.equal(globalStatus.injection.globalPref.maxSharePct, 50, 'status exposes the configured global block share')
      assert.ok(globalStatus.budget.globalPrefCapped >= 1, 'status counts the capped global block')
      assert.ok(globalStatus.budget.globalPrefSavedTokens > 0, 'status reports the tokens the global cap saved')
    } finally {
      writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify(globalCfg, null, 2))
    }

    // Reserve an unused local port and verify standalone `serverMode: 'daemon'` auto-wakes hindsight-embed
    const portFinder = createServer()
    await new Promise((r) => portFinder.listen(0, '127.0.0.1', r))
    const daemonPort = portFinder.address().port
    await new Promise((r) => portFinder.close(r))

    const mockDaemonScript = join(scratch, 'mock-hindsight-embed.mjs')
    const mockPidFile = join(scratch, 'mock-daemon.pid')
    writeFileSync(mockDaemonScript, [
      "import { createServer } from 'node:http'",
      "import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'",
      `const pidFile = ${JSON.stringify(mockPidFile)}`,
      'if (process.argv.includes("stop")) {',
      '  try { const pid = Number(readFileSync(pidFile, "utf8").trim()); if (pid) process.kill(pid, "SIGTERM") } catch {}',
      '  try { unlinkSync(pidFile) } catch {}',
      '  process.exit(0)',
      '}',
      'writeFileSync(pidFile, String(process.pid))',
      'const idx = process.argv.indexOf("--port")',
      'const port = Number(process.argv[idx + 1])',
      'const srv = createServer((req, res) => {',
      '  res.writeHead(200, { "content-type": "application/json" })',
      '  if (req.url === "/health") { res.end(\'{"status":"ok"}\'); return }',
      '  res.end(JSON.stringify({ results: [{ id: "d1", type: "world", text: "Auto-woken daemon memory fact" }] }))',
      '})',
      'process.on("SIGTERM", () => srv.close(() => process.exit(0)))',
      'srv.listen(port, "127.0.0.1", () => {',
      '  const timer = setTimeout(() => srv.close(() => process.exit(0)), 8000)',
      '  timer.unref()',
      '})',
    ].join('\n'))

    writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({
      serverMode: 'daemon',
      apiPort: daemonPort,
      autoInject: 'recall',
      embedPackagePath: mockDaemonScript,
    }, null, 2))
    const daemonTurn = await waterfall(standalone, 'agent/pre-step', {
      agent: { session: { header: { id: 'daemon-wake-session', cwd: repoDir, origin: 'main' } } },
    }, async () => ({ kind: 'enter', messages: [userTurn1] }))
    const daemonText = injectedText(daemonTurn.messages, 'standalone daemon auto-wake turn')
    assert.ok(daemonText.includes('Auto-woken daemon memory fact'), 'standalone daemon mode auto-spawned and recalled')

    // /hindsight probe works against running local daemon, and /hindsight daemon stop cleanly terminates it
    const probeWakeCmd = await cmd.handler({ rawInput: 'probe', agent: { session } })
    assert.equal(probeWakeCmd.kind, 'success')
    assert.match(probeWakeCmd.text, /bank reachable/, '/hindsight probe auto-wokes local daemon')

    const stopDaemonCmd = await cmd.handler({ rawInput: 'daemon stop', agent: { session } })
    assert.equal(stopDaemonCmd.kind, 'success')
    assert.match(stopDaemonCmd.text, /Hindsight daemon stopped/, '/hindsight daemon stop cleanly stopped local daemon')

    // Native agent tools also auto-wake a stopped daemon cleanly when invoked directly
    const wokeViaTool = await callTool('hindsight_recall', { query: 'auto-wake tool check' })
    assert.match(wokeViaTool, /Auto-woken daemon memory fact/, 'native tool hindsight_recall auto-wakes stopped daemon')
    const stopAfterTool = await cmd.handler({ rawInput: 'daemon stop', agent: { session } })
    assert.equal(stopAfterTool.kind, 'success')

    // 9b. Racing wakes must share one spawn. Two sessions opening during a cold
    // start used to each issue `daemon start`, and each start hard-kills the
    // instance the previous attempt had just launched.
    const raceFinder = createServer()
    await new Promise((r) => raceFinder.listen(0, '127.0.0.1', r))
    const racePort = raceFinder.address().port
    await new Promise((r) => raceFinder.close(r))

    const spawnLog = join(scratch, 'race-daemon-spawns.log')
    const slowDaemon = join(scratch, 'mock-slow-embed.mjs')
    writeFileSync(slowDaemon, [
      "import { appendFileSync } from 'node:fs'",
      "import { createServer } from 'node:http'",
      `appendFileSync(${JSON.stringify(spawnLog)}, 'spawn\\n')`,
      'const idx = process.argv.indexOf("--port")',
      'const port = Number(process.argv[idx + 1])',
      'setTimeout(() => {',
      '  const srv = createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })) })',
      '  srv.listen(port, "127.0.0.1", () => { const timer = setTimeout(() => process.exit(0), 8000); timer.unref() })',
      '}, 900)',
    ].join('\n'))

    const { ensureDaemonAwake } = await import(pathToFileURL(join(root, 'lib', 'http-client.js')).href)
    const wakeAfter = (delayMs) => new Promise((resolveWake) => {
      setTimeout(() => {
        resolveWake(ensureDaemonAwake({
          apiUrl: `http://127.0.0.1:${racePort}`,
          apiPort: racePort,
          embedPackagePath: slowDaemon,
          waitMs: 5000,
        }))
      }, delayMs)
    })
    const [wakeA, wakeB] = await Promise.all([wakeAfter(0), wakeAfter(60)])
    assert.ok(wakeA.ok && wakeB.ok, `both racing wakes reach a healthy daemon (${wakeA.error ?? 'ok'} / ${wakeB.error ?? 'ok'})`)
    const spawnCount = readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).length
    assert.equal(spawnCount, 1, 'racing wakes spawn the daemon exactly once')
    assert.ok(wakeA.joined === true || wakeB.joined === true, 'the racing caller joins the in-flight attempt')
  } finally {
    writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify(baseCfg, null, 2))
  }

  for (const dispose of standalone.disposers) dispose()
  console.log('integration: standalone checks passed')
} finally {
  await new Promise((resolveClose) => mockServer.close(resolveClose))
}

// ---------------------------------------------------------------------------
// Part 2 (Optional): If @vectorize-io/hindsight-coding-agents is present on
// disk, also verify hook composition with its real `createDshHooks`.
// ---------------------------------------------------------------------------
const PACKAGE = ['node_modules', '@vectorize-io', 'hindsight-coding-agents']
const candidates = process.env.HINDSIGHT_INTEGRATION_DIR
  ? [process.env.HINDSIGHT_INTEGRATION_DIR]
  : [join(root, ...PACKAGE)]
if (!process.env.HINDSIGHT_INTEGRATION_DIR) {
  const profilesRoot = join(initialDshHome, 'profiles')
  if (existsSync(profilesRoot)) {
    for (const profile of readdirSync(profilesRoot).sort()) candidates.push(join(profilesRoot, profile, ...PACKAGE))
  }
}
const packageDir = candidates.filter(Boolean).find((candidate) => existsSync(join(candidate, 'dist', 'dsh.js')))

if (!packageDir) {
  console.log('integration: external hook check skipped (@vectorize-io/hindsight-coding-agents not installed; standalone mode verified)')
  process.exit(0)
}

const extProfile = join(scratch, 'ext-profile')
mkdirSync(join(extProfile, 'node_modules', '@vectorize-io', 'hindsight-coding-agents'), { recursive: true })
writeFileSync(
  join(extProfile, 'node_modules', '@vectorize-io', 'hindsight-coding-agents', 'package.json'),
  '{"name":"@vectorize-io/hindsight-coding-agents","version":"0.8.7"}',
)
writeFileSync(join(extProfile, 'package.json'), JSON.stringify({
  name: 'integration-profile',
  private: true,
  dependencies: { '@vectorize-io/hindsight-coding-agents': '0.8.7' },
  dsh: { profile: { bundles: ['@vectorize-io/hindsight-coding-agents'] } },
}, null, 2))
process.env.DSH_PROFILE_DIR = extProfile
process.env.DSH_HOME = join(scratch, 'ext-dsh-home')
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({ observationScopes: 'shared' }, null, 2))

const integration = await import(pathToFileURL(join(packageDir, 'dist', 'dsh.js')).href)
assert.equal(typeof integration.createDshHooks, 'function', 'the external package exports createDshHooks')

const cap = 500
const bulk = Array.from({ length: 260 }, (_, index) => `memory line ${index}: 这是一条项目记忆 with detail about the repo and its decisions.`).join('\n')
const workspace = {
  root: scratch,
  seeded: undefined,
  core: {
    async seedIfCold() { return { seeded: true } },
    async onPrompt(sessionId, prompt) {
      assert.ok(sessionId)
      assert.match(prompt, /do the thing/)
    },
    getInjection() { return bulk },
  },
}
const hooks = integration.createDshHooks((agent) => (agent?.session?.header?.origin === 'subagent' ? undefined : workspace))
const extHarness = makeHarness()
apply(extHarness.ctx, { autoTune: false, maxInjectTokens: cap })
extHarness.ctx.on('agent/session-start', hooks.sessionStart)
extHarness.ctx.on('agent/pre-step', hooks.preStep, { prepend: true })

const extAgent = { session: { header: { id: 'integration-session', cwd: scratch, origin: 'main' }, events: [] } }
for (const entry of [...(extHarness.handlers.get('agent/session-start') ?? [])]) entry.handler({ agent: extAgent })
const human = { id: 'human', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do the thing' }] }
const extDecision = await waterfall(extHarness, 'agent/pre-step', { agent: extAgent, signal: { aborted: false } }, async () => ({
  kind: 'enter',
  messages: [human],
}))
const extText = injectedText(extDecision.messages, 'external hook turn')
assert.ok(estimateTokens(extText) <= cap, `external hook payload stays within cap (${estimateTokens(extText)} <= ${cap})`)
for (const dispose of extHarness.disposers) dispose()
console.log(`integration: external hook check also passed against ${join(packageDir, 'dist', 'dsh.js')}`)

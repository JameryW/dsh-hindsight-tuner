#!/usr/bin/env node
/**
 * Strict content-level memory snapshot tests.
 *
 * The failure this pins: `eval/bank.mjs` format@2 fingerprints only the Pages
 * *tree* + stats, and page bodies are not in the tree. Rewriting a page body
 * while keeping the node count therefore left the frozen-bank guard green. This
 * suite starts a local fake Hindsight bank (127.0.0.1, ephemeral port, no
 * network) and proves the strict snapshot closes that hole:
 *
 * - the same bank captured twice yields the same page hashes and root hash;
 * - editing ONE body while tree/stats/node count stay identical is invisible to
 *   format@2 verification and caught by strict verification with a diff naming
 *   the page id, path, and both hashes (never the body text);
 * - a missing page-body endpoint produces explicit partial coverage, and
 *   `requireComplete` makes it throw rather than silently claim more than it has;
 * - partial verification is labelled partial, never "verified";
 * - page hashing is deterministic across root/nested traversal order and across
 *   the modern and legacy page routes;
 * - format@2 files and validation errors keep their historical behavior;
 * - tampered, reordered, body-smuggling, and corrupt snapshot files are rejected
 *   by `readFingerprint()` / `readSnapshot()` instead of being treated as
 *   evidence.
 *
 * Everything is local and deterministic, and all snapshot files are written
 * under a temporary directory that is removed on exit. Windows-safe: no shell,
 * no POSIX-only paths, no fixed ports.
 *
 * Run: node test/snapshot.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BankError,
  FINGERPRINT_FORMAT,
  STRICT_FINGERPRINT_FORMAT,
  assertFrozen,
  captureFingerprint,
  canonicalJson,
  fingerprintOf,
  isStrictFingerprint,
  readFingerprint,
  verifyFingerprint,
  writeFingerprint,
} from '../eval/bank.mjs'
import {
  canonicalJson as contentCanonicalJson,
  hashPageBodies,
  hashTree,
  normalizePageBody,
  sha256Hex,
} from '../lib/snapshot/content-hash.js'
import {
  SNAPSHOT_SCHEMA,
  buildManifest,
  diffSnapshots,
  inspectSnapshot,
  validateManifest,
} from '../lib/snapshot/manifest.js'
import { readSnapshot, writeSnapshot } from '../lib/snapshot/snapshot-store.js'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-snapshot-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const BANK = 'coding-agent::snapshot bank+slash/path'
const BANK_PREFIX = `/v1/default/banks/${encodeURIComponent(BANK)}/`
const TIMEOUT_MS = 5000

const PAGE_IDS = ['page-1', 'page-2', 'page-3', 'page-4', 'weird page/id']

function pageFixtures() {
  return {
    'page-1': {
      id: 'page-1',
      name: 'First page',
      content: 'First page fact: the router lives in src/router.js.\r\nSecond line must keep its spacing.',
    },
    'page-2': { id: 'page-2', name: 'Second page', markdown: '# Second\n\nNested page content.' },
    'page-3': { id: 'page-3', name: 'Third page', body: 'Third page body.' },
    'page-4': { id: 'page-4', name: 'Fourth page', content: '' },
    'weird page/id': { id: 'weird page/id', name: 'Weird id', text: 'Body behind an encoded id.' },
  }
}

function treeFixture() {
  return {
    roots: [
      {
        id: 'root-alpha',
        kind: 'folder',
        name: 'Alpha',
        parent_id: null,
        description: 'alpha root',
        children: [
          { id: 'page-2', kind: 'page', name: 'Second page', description: 'second page' },
          { id: 'page-1', kind: 'page', name: 'First page', description: 'first page' },
        ],
      },
      {
        id: 'root-beta',
        kind: 'folder',
        name: 'Beta',
        parent_id: null,
        description: 'beta root',
        children: [
          { id: 'page-3', kind: 'page', name: 'Third page' },
          {
            id: 'folder-nested',
            kind: 'folder',
            name: 'Nested',
            children: [
              { id: 'page-4', kind: 'folder', name: 'Fourth page', mental_model_id: 'mm-4' },
              { id: 'weird page/id', kind: 'page', name: 'Weird id' },
            ],
          },
        ],
      },
    ],
  }
}

function statsFixture() {
  return {
    bank_id: BANK,
    total_nodes: 5,
    total_links: 2,
    total_documents: 3,
    nodes_by_fact_type: { fact: 5 },
    links_by_link_type: { semantic: 2 },
    pending_operations: 0,
    failed_operations: 0,
    operations_by_status: {},
    last_consolidated_at: '2026-01-01T00:00:00Z',
  }
}

/**
 * Local fake Hindsight bank. `bodyRoutes` switches the page-body endpoints:
 * 'modern' (default), 'legacy' (modern route unrouted-404s, legacy serves),
 * 'missing' (both 404 the way a backend without page bodies would).
 */
async function startMockBank({ bodyRoutes = 'modern' } = {}) {
  const state = {
    bank: BANK,
    tree: treeFixture(),
    stats: statsFixture(),
    pages: pageFixtures(),
    bodyRoutes,
    requests: [],
  }
  const server = createServer((request, response) => {
    const respond = (status, body) => {
      const payload = JSON.stringify(body)
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.setHeader('content-length', Buffer.byteLength(payload))
      response.end(payload)
    }
    try {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      state.requests.push({ pathname, authorization: request.headers.authorization ?? null })
      if (!pathname.startsWith(BANK_PREFIX)) {
        respond(404, { detail: 'Not Found' })
        return
      }
      const rest = pathname.slice(BANK_PREFIX.length)
      if (rest === 'pages/tree' || rest === 'knowledge-base/tree') {
        respond(200, state.tree)
        return
      }
      if (rest === 'stats') {
        respond(200, state.stats)
        return
      }
      const servePage = (id) => {
        const page = state.pages[id]
        if (!page) {
          respond(404, { detail: 'Not Found' })
          return
        }
        respond(200, page)
      }
      const modernPage = rest.match(/^pages\/(.+)$/)
      if (modernPage) {
        if (state.bodyRoutes === 'legacy' || state.bodyRoutes === 'missing') {
          respond(404, { detail: 'Not Found' })
          return
        }
        servePage(decodeURIComponent(modernPage[1]))
        return
      }
      const legacyPage = rest.match(/^knowledge-base\/pages\/(.+)$/)
      if (legacyPage) {
        if (state.bodyRoutes === 'missing') {
          respond(404, { detail: 'Not Found' })
          return
        }
        servePage(decodeURIComponent(legacyPage[1]))
        return
      }
      respond(404, { detail: 'Not Found' })
    } catch (error) {
      respond(500, { detail: error && error.message ? error.message : String(error) })
    }
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  return {
    state,
    apiUrl: `http://127.0.0.1:${address.port}`,
    close() {
      return new Promise((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()))
      })
    },
  }
}

let checkCount = 0

/** Await a check body; prints `ok name`, rethrows on failure for a clear stack. */
async function check(name, body) {
  checkCount += 1
  try {
    await body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function idsOf(entries) {
  return entries.map((entry) => entry.id)
}

// ---------------------------------------------------------------------------
// Pure hashing rules
// ---------------------------------------------------------------------------

await check('canonicalJson matches eval/bank.mjs and normalises CRLF only', () => {
  const fixtures = [
    null,
    'text',
    42,
    true,
    [3, 1, 2],
    { b: 2, a: { d: 4, c: 3 } },
    { list: [{ z: 1, y: 2 }] },
    { drop: undefined, keep: 1 },
  ]
  for (const fixture of fixtures) {
    assert.equal(contentCanonicalJson(fixture), canonicalJson(fixture), `canonical JSON parity for ${String(fixture)}`)
  }
  assert.equal(normalizePageBody('a\r\nb\rc\n'), 'a\nb\rc\n', 'CRLF pairs become LF, a lone CR is preserved')
  assert.equal(normalizePageBody('  spaced body  \n'), '  spaced body  \n', 'whitespace is never trimmed')
  assert.throws(() => normalizePageBody(null), TypeError, 'non-string bodies are rejected, not coerced to empty')
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(hashTree({ roots: [] }), sha256Hex(canonicalJson({ roots: [] })))
})

await check('hashPageBodies is id-sorted, CRLF-stable, and rejects duplicates', () => {
  const entries = [
    { id: 'zeta', path: 'Root/Zeta', name: 'Zeta', body: 'zeta\r\nbody' },
    { id: 'alpha', path: 'Root/Alpha', name: 'Alpha', body: 'alpha\nbody' },
  ]
  const forward = hashPageBodies(entries)
  const reversed = hashPageBodies([...entries].reverse())
  assert.deepEqual(forward, reversed, 'tree order cannot change the manifest')
  assert.deepEqual(idsOf(forward), ['alpha', 'zeta'], 'ids are sorted, not traversal-ordered')
  assert.equal(
    forward[0].bodyHash,
    hashPageBodies([{ id: 'alpha', body: 'alpha\r\nbody' }])[0].bodyHash,
    'CRLF and LF bodies hash identically',
  )
  assert.notEqual(
    hashPageBodies([{ id: 'alpha', body: 'alpha\nbody ' }])[0].bodyHash,
    forward[0].bodyHash,
    'a trailing space is a content change',
  )
  assert.throws(() => hashPageBodies([{ id: 'a', body: 'x' }, { id: 'a', body: 'y' }]), /duplicate page id/)
  assert.throws(() => hashPageBodies([{ id: 'a', body: null }]), TypeError)
})

// ---------------------------------------------------------------------------
// Live captures against the fake bank
// ---------------------------------------------------------------------------

const bank = await startMockBank()
let legacyBaseline = null
let strictBaseline = null
let strictFile = null
let partialBaseline = null

try {
  await check('format@2 capture and verification are unchanged', async () => {
    const requestsBefore = bank.state.requests.length
    legacyBaseline = await captureFingerprint({ apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS })
    assert.equal(legacyBaseline.format, FINGERPRINT_FORMAT)
    assert.equal(legacyBaseline.schema, undefined, 'format@2 has no manifest schema')
    assert.equal(legacyBaseline.pageHashes, undefined, 'format@2 has no page hashes')
    assert.equal(legacyBaseline.partial, undefined, 'format@2 has no partial flag')
    assert.equal(
      legacyBaseline.fingerprint,
      fingerprintOf({ tree: legacyBaseline.tree, stats: legacyBaseline.stats }),
      'verifyfingerprint digest is the historical one',
    )
    const requests = bank.state.requests.slice(requestsBefore)
    const paths = requests.map((request) => request.pathname)
    assert.ok(paths.some((path) => path === `${BANK_PREFIX}pages/tree`), 'encoded tree path requested')
    assert.ok(paths.some((path) => path === `${BANK_PREFIX}stats`), 'stats requested')
    assert.ok(
      !requests.some((request) => /\/pages\/page-/.test(request.pathname)),
      'format@2 never reads page bodies',
    )
    const second = await captureFingerprint({ apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS })
    assert.equal(second.fingerprint, legacyBaseline.fingerprint, 'stable while the bank is unchanged')

    const legacyFile = join(scratch, 'fingerprints', 'legacy@2.json')
    assert.equal(writeFingerprint(legacyFile, legacyBaseline), legacyFile)
    const loaded = readFingerprint(legacyFile)
    assert.equal(loaded.fingerprint, legacyBaseline.fingerprint)
    assert.equal(loaded.format, FINGERPRINT_FORMAT)
    const verification = await verifyFingerprint(legacyFile, { apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS })
    assert.equal(verification.ok, true)
    assert.equal(verification.strict, undefined, 'format@2 result stays in its historical shape')
    assert.deepEqual(verification.diffs, [])
  })

  await check('readFingerprint keeps the predates-@2 error for unknown formats', () => {
    const oldFile = join(scratch, 'fingerprints', 'legacy@1.json')
    writeFileSync(
      oldFile,
      JSON.stringify({
        format: 'dsh-hindsight-tuner/bank-fingerprint@1',
        fingerprint: '0'.repeat(64),
        tree: {},
        stats: {},
      }),
      'utf8',
    )
    assert.throws(() => readFingerprint(oldFile), /predates dsh-hindsight-tuner\/bank-fingerprint@2/)
  })

  await check('strict capture hashes every page body and is stable across captures', async () => {
    const requestsBefore = bank.state.requests.length
    strictBaseline = await captureFingerprint({
      apiUrl: bank.apiUrl,
      bank: BANK,
      token: 'tok-strict',
      timeoutMs: TIMEOUT_MS,
      strict: true,
    })
    const requests = bank.state.requests.slice(requestsBefore)
    assert.equal(strictBaseline.format, STRICT_FINGERPRINT_FORMAT)
    assert.equal(isStrictFingerprint(strictBaseline), true)
    assert.equal(strictBaseline.schema, SNAPSHOT_SCHEMA)
    assert.equal(strictBaseline.partial, false)
    assert.equal(strictBaseline.coverage.pageBodies, 'complete')
    assert.equal(strictBaseline.coverage.sourceDocuments, 'unavailable')
    assert.equal(strictBaseline.coverage.atomicFacts, 'unavailable')
    assert.equal(strictBaseline.bankConfigHash, undefined)
    assert.equal(strictBaseline.pageHashes.length, PAGE_IDS.length)
    assert.deepEqual(idsOf(strictBaseline.pageHashes), PAGE_IDS, 'hashes sorted by page id')
    assert.equal(
      strictBaseline.fingerprint,
      legacyBaseline.fingerprint,
      'strict capture keeps the format@2 digest of the same tree+stats',
    )
    assert.equal(strictBaseline.baseFormat, FINGERPRINT_FORMAT)
    validateManifest(strictBaseline)
    assert.deepEqual(strictBaseline.coverage.unreadablePages, undefined)

    const bodyRequests = requests.filter((request) => /\/pages\/(?!tree$)/.test(request.pathname))
    assert.equal(bodyRequests.length, PAGE_IDS.length, 'one page-body request per page')
    assert.deepEqual(
      bodyRequests.map((request) => decodeURIComponent(request.pathname.split('/').pop())),
      PAGE_IDS,
      'body requests follow the deterministic id order',
    )
    assert.ok(
      bodyRequests.every((request) => request.authorization === 'Bearer tok-strict'),
      'the token is sent on page-body requests',
    )
    assert.ok(
      requests.some((request) => request.pathname.includes(encodeURIComponent('weird page/id'))),
      'page ids with spaces/slashes are URL-encoded',
    )

    const second = await captureFingerprint({ apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS, strict: true })
    assert.equal(second.rootHash, strictBaseline.rootHash, 'same bank twice -> same root hash')
    assert.deepEqual(second.pageHashes, strictBaseline.pageHashes, 'same per-page hashes')
    assert.deepEqual(second.coverage, strictBaseline.coverage)
    assert.equal(second.partial, false)
    assert.equal(Number.isNaN(Date.parse(second.capturedAt)), false, 'capturedAt is an ISO timestamp')
  })

  await check('inspectSnapshot reports complete content coverage and explicit gaps', () => {
    const text = inspectSnapshot(strictBaseline).join('\n')
    assert.ok(text.includes(SNAPSHOT_SCHEMA))
    assert.ok(text.includes('coverage gaps'))
    assert.ok(text.includes('page bodies: all 5 page(s) hashed'))
    assert.ok(text.includes('atomic facts: unavailable'))
    assert.ok(text.includes('index/embedding state: not covered'))
    assert.ok(text.includes('partial: no'))
    assert.ok(text.includes(strictBaseline.rootHash))
    assert.ok(text.includes('guarantee: page-content identity'))
  })

  await check('strict snapshot files round-trip and verify as verified', async () => {
    strictFile = join(scratch, 'snapshots', 'strict-baseline.json')
    assert.equal(writeFingerprint(strictFile, strictBaseline), strictFile)
    const text = readFileSync(strictFile, 'utf8')
    assert.ok(text.endsWith('\n'), 'snapshot file ends with a newline')
    assert.ok(!text.includes('First page fact'), 'snapshot files store hashes, never page bodies')
    assert.ok(!text.includes('Nested page content'), 'snapshot files store hashes, never page bodies')

    const loaded = readFingerprint(strictFile)
    assert.equal(loaded.rootHash, strictBaseline.rootHash)
    assert.equal(loaded.schema, SNAPSHOT_SCHEMA)
    assert.equal(loaded.format, STRICT_FINGERPRINT_FORMAT)
    assert.equal(readSnapshot(strictFile).rootHash, strictBaseline.rootHash, 'snapshot-store reads the same file')

    const verification = await verifyFingerprint(strictFile, {
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
    })
    assert.equal(verification.ok, true)
    assert.equal(verification.strict, true)
    assert.equal(verification.label, 'verified')
    assert.equal(verification.partial, false)
    assert.deepEqual(verification.diffs, [])
    assert.deepEqual(verification.changes, [])
    assert.equal(verification.expectedRootHash, strictBaseline.rootHash)
    assert.equal(verification.actualRootHash, strictBaseline.rootHash)
  })

  await check('a page-body-only edit is invisible to format@2 but caught by strict verification', async () => {
    const original = bank.state.pages['page-2'].markdown
    bank.state.pages['page-2'].markdown = '# Second\n\nNested page content MUTATED.'
    try {
      const treeAndStatsOnly = await captureFingerprint({ apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS })
      assert.equal(
        treeAndStatsOnly.fingerprint,
        legacyBaseline.fingerprint,
        'format@2 cannot see a body edit: this is the gap the strict snapshot closes',
      )
      const legacyVerification = await verifyFingerprint(legacyBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(legacyVerification.ok, true, 'format@2 verification still passes')

      const verification = await verifyFingerprint(strictBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(verification.ok, false)
      assert.equal(verification.strict, true)
      assert.equal(verification.label, 'changed')
      assert.equal(verification.partial, false)
      const bodyChange = verification.changes.find((change) => change.type === 'page-body')
      assert.ok(bodyChange, `expected a page-body change, got ${JSON.stringify(verification.changes)}`)
      assert.equal(bodyChange.id, 'page-2')
      assert.equal(bodyChange.path, 'Alpha/Second page')
      assert.match(bodyChange.before, /^[0-9a-f]{64}$/)
      assert.match(bodyChange.after, /^[0-9a-f]{64}$/)
      assert.notEqual(bodyChange.before, bodyChange.after)

      const bodyDiff = verification.diffs.find((diff) => diff.includes('page body changed'))
      assert.ok(bodyDiff, `expected a page-body diff, got ${JSON.stringify(verification.diffs)}`)
      assert.ok(bodyDiff.includes('"page-2"'), 'diff names the page id')
      assert.ok(bodyDiff.includes('Alpha/Second page'), 'diff names the page path')
      assert.ok(bodyDiff.includes(bodyChange.before) && bodyDiff.includes(bodyChange.after), 'diff carries hashes')
      assert.equal(verification.actual.pageTreeHash, strictBaseline.pageTreeHash, 'tree hash unchanged')
      assert.equal(verification.actual.statsHash, strictBaseline.statsHash, 'stats hash unchanged')
      assert.ok(
        verification.diffs.some((diff) => diff.startsWith('rootHash: expected')),
        'rootHash mismatch reported',
      )
      assert.ok(
        !JSON.stringify(verification).includes('MUTATED'),
        'verification output never leaks page bodies',
      )

      const fromFile = await verifyFingerprint(strictFile, { apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS })
      assert.equal(fromFile.ok, false)
      await assert.rejects(
        () => assertFrozen(strictFile, { apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS }),
        (error) =>
          error instanceof BankError &&
          error.message.includes('page body changed') &&
          error.message.includes('page-2') &&
          !error.message.includes('MUTATED'),
        'assertFrozen reports the changed body without leaking it',
      )
    } finally {
      bank.state.pages['page-2'].markdown = original
    }
    const restored = await verifyFingerprint(strictBaseline, { apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS })
    assert.equal(restored.ok, true, 'verification passes again once the body is restored')
    assert.equal(restored.label, 'verified')
  })

  await check('strict verification reports a page added and a page removed with ids and paths', async () => {
    const addedNode = { id: 'page-9', kind: 'page', name: 'Ninth page' }
    bank.state.tree.roots[1].children.push(addedNode)
    bank.state.pages['page-9'] = { id: 'page-9', name: 'Ninth page', content: 'Ninth page body.' }
    try {
      const verification = await verifyFingerprint(strictBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(verification.ok, false)
      const added = verification.changes.find((change) => change.type === 'page-added')
      assert.ok(added, `expected page-added, got ${JSON.stringify(verification.changes)}`)
      assert.equal(added.id, 'page-9')
      assert.equal(added.path, 'Beta/Ninth page')
      assert.ok(verification.diffs.some((diff) => diff.includes('page added') && diff.includes('page-9')))
      assert.ok(verification.diffs.some((diff) => diff.includes('page tree hash')))
    } finally {
      bank.state.tree.roots[1].children.pop()
      delete bank.state.pages['page-9']
    }

    const removedNode = bank.state.tree.roots[0].children.shift()
    try {
      const verification = await verifyFingerprint(strictBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(verification.ok, false)
      const removed = verification.changes.find((change) => change.type === 'page-removed')
      assert.ok(removed, `expected page-removed, got ${JSON.stringify(verification.changes)}`)
      assert.equal(removed.id, 'page-2')
      assert.equal(removed.path, 'Alpha/Second page')
      assert.ok(verification.diffs.some((diff) => diff.includes('page removed') && diff.includes('page-2')))
    } finally {
      bank.state.tree.roots[0].children.unshift(removedNode)
    }
  })

  await check('strict verification reports stats drift with field-level detail', async () => {
    bank.state.stats.total_nodes = 6
    try {
      const verification = await verifyFingerprint(strictBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(verification.ok, false)
      assert.ok(verification.changes.some((change) => change.type === 'stats'))
      assert.ok(verification.diffs.some((diff) => diff.startsWith('stats hash:')))
      assert.ok(verification.diffs.some((diff) => diff.includes('stats.total_nodes')))
    } finally {
      bank.state.stats.total_nodes = 5
    }
  })

  await check('strict capture falls back to the legacy page route only for unrouted 404s', async () => {
    bank.state.bodyRoutes = 'legacy'
    try {
      const capture = await captureFingerprint({
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
        strict: true,
      })
      assert.equal(capture.partial, false)
      assert.equal(capture.coverage.pageBodies, 'complete')
      assert.equal(capture.rootHash, strictBaseline.rootHash, 'same bodies -> same root hash via either route')
      assert.deepEqual(capture.pageHashes, strictBaseline.pageHashes)
      const paths = bank.state.requests.slice(-12).map((request) => request.pathname)
      assert.ok(paths.some((path) => path.includes('/pages/page-1')), 'modern route attempted first')
      assert.ok(
        paths.some((path) => path.includes('/knowledge-base/pages/page-1')),
        'legacy alias used for the unrouted 404',
      )
    } finally {
      bank.state.bodyRoutes = 'modern'
    }
  })

  await check('missing page body routes produce partial coverage; requireComplete throws', async () => {
    bank.state.bodyRoutes = 'missing'
    try {
      let thrown = null
      try {
        await captureFingerprint({ apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS, strict: true })
      } catch (error) {
        thrown = error
      }
      assert.ok(thrown instanceof BankError, 'requireComplete throws BankError')
      assert.ok(thrown.message.includes('partial'), 'error is labelled partial')
      assert.ok(thrown.message.includes('"page-1"'), 'error lists the unreadable page ids')
      assert.ok(thrown.message.includes('HTTP 404'), 'error explains the endpoint failure')
      assert.equal(thrown.partial, true)

      partialBaseline = await captureFingerprint({
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
        strict: true,
        requireComplete: false,
      })
      assert.equal(partialBaseline.partial, true)
      assert.equal(partialBaseline.coverage.pageBodies, 'partial')
      assert.equal(partialBaseline.pageHashes.length, 0)
      assert.deepEqual(idsOf(partialBaseline.coverage.unreadablePages), PAGE_IDS)
      assert.ok(
        partialBaseline.coverage.unreadablePages.every((page) => page.error === 'HTTP 404'),
        'unreadable pages record a body-free reason',
      )
      assert.equal(partialBaseline.rootHash, (
        await captureFingerprint({
          apiUrl: bank.apiUrl,
          bank: BANK,
          timeoutMs: TIMEOUT_MS,
          strict: true,
          requireComplete: false,
        })
      ).rootHash, 'a partial capture is stable too')

      const text = inspectSnapshot(partialBaseline).join('\n')
      assert.ok(text.includes('coverage: page bodies partial'))
      assert.ok(text.includes('partial: yes'))
      assert.ok(text.includes('page bodies: 5 of 5 page(s) unreadable'))
      assert.ok(text.includes('"page-1"'))
      assert.ok(text.includes('HTTP 404'))

      const partialFile = join(scratch, 'snapshots', 'strict-partial.json')
      writeFingerprint(partialFile, partialBaseline)
      const loaded = readFingerprint(partialFile)
      assert.equal(loaded.partial, true)
      assert.equal(loaded.coverage.pageBodies, 'partial')
    } finally {
      bank.state.bodyRoutes = 'modern'
    }
  })

  await check('partial verification is labelled partial, never verified', async () => {
    bank.state.bodyRoutes = 'missing'
    try {
      const stillPartial = await verifyFingerprint(partialBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(stillPartial.ok, true, 'unchanged partial baseline verifies within its coverage')
      assert.equal(stillPartial.label, 'partial')
      assert.equal(stillPartial.partial, true)
      assert.deepEqual(stillPartial.diffs, [])
      assert.ok(
        stillPartial.coverageNotes.some((note) => note.includes('both captures are partial')),
        `expected a partial-coverage note, got ${JSON.stringify(stillPartial.coverageNotes)}`,
      )
    } finally {
      bank.state.bodyRoutes = 'modern'
    }

    const expanded = await verifyFingerprint(partialBaseline, {
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
    })
    assert.equal(expanded.ok, true, 'a grown coverage does not fail a partial baseline')
    assert.equal(expanded.label, 'partial', 'still partial: the frozen snapshot cannot prove the new bodies')
    assert.equal(expanded.partial, true)
    assert.ok(
      expanded.coverage.differences.some((difference) => difference.includes('page bodies: partial -> complete')),
      `expected a coverage difference, got ${JSON.stringify(expanded.coverage.differences)}`,
    )
    assert.ok(expanded.coverageNotes.some((note) => note.includes('partial in the frozen snapshot')))

    bank.state.bodyRoutes = 'missing'
    try {
      const degraded = await verifyFingerprint(strictBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(degraded.ok, false, 'a complete frozen snapshot cannot verify against a partial capture')
      assert.equal(degraded.partial, true)
      assert.ok(
        degraded.diffs.some((diff) => diff.includes('page body coverage: expected complete, actual partial')),
        `expected a coverage failure, got ${JSON.stringify(degraded.diffs)}`,
      )
      await assert.rejects(
        () => assertFrozen(strictFile, { apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS }),
        (error) => error instanceof BankError && error.message.includes('partial'),
        'assertFrozen labels the coverage degradation',
      )
    } finally {
      bank.state.bodyRoutes = 'modern'
    }
  })

  await check('page hashes are deterministic across root and nested traversal order', async () => {
    const original = bank.state.tree
    bank.state.tree = {
      roots: [...original.roots]
        .reverse()
        .map((root) => ({ ...root, children: [...root.children].reverse() })),
    }
    try {
      const reversed = await captureFingerprint({
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
        strict: true,
      })
      assert.deepEqual(reversed.pageHashes, strictBaseline.pageHashes, 'per-page hashes are traversal-order independent')
      assert.deepEqual(reversed.coverage, strictBaseline.coverage, 'coverage is traversal-order independent')
      assert.notEqual(
        reversed.pageTreeHash,
        strictBaseline.pageTreeHash,
        'tree order is part of the tree hash, exactly as in format@2',
      )
      const verification = await verifyFingerprint(strictBaseline, {
        apiUrl: bank.apiUrl,
        bank: BANK,
        timeoutMs: TIMEOUT_MS,
      })
      assert.equal(verification.ok, false)
      assert.ok(verification.changes.some((change) => change.type === 'page-tree'))
    } finally {
      bank.state.tree = original
    }
    const restored = await verifyFingerprint(strictBaseline, { apiUrl: bank.apiUrl, bank: BANK, timeoutMs: TIMEOUT_MS })
    assert.equal(restored.ok, true)
    assert.equal(restored.label, 'verified')
  })

  await check('strict capture records supplied repository/backend/history metadata and source documents', async () => {
    const metadata = {
      repository: { repo: '/repos/dsh-hindsight-tuner', headSha: 'abc1234' },
      historyCutoff: '2026-01-01T00:00:00.000Z',
      backend: { name: 'hindsight', version: '1.2.0', models: { embedding: 'bge-small' } },
      bankConfigHash: sha256Hex('{"dynamic_bank_id":false}'),
      sourceDocuments: [
        { id: 'doc-1', path: 'docs/ARCHITECTURE.md', body: 'Architecture doc\r\ncontent.' },
      ],
    }
    const withMeta = await captureFingerprint({
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
      strict: true,
      ...metadata,
    })
    assert.deepEqual(withMeta.repository, metadata.repository)
    assert.deepEqual(withMeta.historyCutoff, { asOf: metadata.historyCutoff })
    assert.deepEqual(withMeta.backend, metadata.backend)
    assert.equal(withMeta.bankConfigHash, metadata.bankConfigHash)
    assert.equal(withMeta.coverage.sourceDocuments, 'hashed')
    assert.equal(withMeta.sourceDocumentHashes.length, 1)
    assert.equal(withMeta.sourceDocumentHashes[0].id, 'doc-1')
    assert.notEqual(withMeta.rootHash, strictBaseline.rootHash, 'identity metadata is part of the root hash')

    const lines = inspectSnapshot(withMeta).join('\n')
    assert.ok(lines.includes('bank config: sha256'))
    assert.ok(lines.includes('repository: /repos/dsh-hindsight-tuner @ abc1234'))
    assert.ok(lines.includes('history cutoff:'))
    assert.ok(lines.includes('backend:'))
    assert.ok(lines.includes('source documents: 1 document hash(es) recorded'))

    const emptyDocs = await captureFingerprint({
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
      strict: true,
      sourceDocuments: [],
    })
    assert.equal(emptyDocs.coverage.sourceDocuments, 'unavailable')
    assert.equal(emptyDocs.sourceDocumentHashes, undefined, 'an empty document list is not a hashed claim')

    await assert.rejects(
      () =>
        captureFingerprint({
          apiUrl: bank.apiUrl,
          bank: BANK,
          timeoutMs: TIMEOUT_MS,
          strict: true,
          backend: { bogus: 'x' },
        }),
      (error) => error instanceof BankError && error.message.includes('strict memory snapshot'),
      'invalid identity metadata surfaces as an actionable BankError',
    )

    const withoutMeta = await verifyFingerprint(withMeta, {
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
    })
    assert.equal(withoutMeta.ok, true, 'missing verification metadata is a note, not invented evidence')
    assert.equal(withoutMeta.label, 'partial')
    assert.ok(
      withoutMeta.coverageNotes.some((note) => note.includes('not re-verified')),
      `expected not-re-verified notes, got ${JSON.stringify(withoutMeta.coverageNotes)}`,
    )

    const withSameMeta = await verifyFingerprint(withMeta, {
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
      ...metadata,
    })
    assert.equal(withSameMeta.ok, true)
    assert.equal(withSameMeta.label, 'verified')
    assert.equal(withSameMeta.partial, false)
    assert.deepEqual(withSameMeta.diffs, [])

    const changedRepo = await verifyFingerprint(withMeta, {
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
      ...metadata,
      repository: { repo: '/repos/other', headSha: 'abc1234' },
    })
    assert.equal(changedRepo.ok, false)
    assert.ok(changedRepo.diffs.some((diff) => diff.startsWith('repository: expected')))

    const changedConfig = await verifyFingerprint(withMeta, {
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
      ...metadata,
      bankConfigHash: sha256Hex('{"dynamic_bank_id":true}'),
    })
    assert.equal(changedConfig.ok, false)
    assert.ok(changedConfig.diffs.some((diff) => diff.startsWith('bankConfigHash: expected')))

    const changedDoc = await verifyFingerprint(withMeta, {
      apiUrl: bank.apiUrl,
      bank: BANK,
      timeoutMs: TIMEOUT_MS,
      ...metadata,
      sourceDocuments: [{ id: 'doc-1', path: 'docs/ARCHITECTURE.md', body: 'Different content.' }],
    })
    assert.equal(changedDoc.ok, false)
    assert.ok(
      changedDoc.diffs.some((diff) => diff.includes('source document content changed') && diff.includes('doc-1')),
    )
    assert.ok(!JSON.stringify(changedDoc).includes('Different content.'), 'document bodies are never leaked')
  })

  await check('diffSnapshots reports page added/removed/body and metadata changes', () => {
    const pageTreeHash = hashTree({ roots: [{ id: 'root', name: 'Root' }] })
    const statsHash = sha256Hex(canonicalJson({ total_nodes: 3 }))
    const base = buildManifest({
      bank: { apiUrl: 'http://127.0.0.1:9077', bankId: 'unit-bank' },
      pageTreeHash,
      statsHash,
      pageHashes: hashPageBodies([
        { id: 'p1', path: 'Root/P1', name: 'P1', body: 'one' },
        { id: 'p2', path: 'Root/P2', name: 'P2', body: 'two' },
        { id: 'p3', path: 'Root/P3', name: 'P3', body: 'three' },
      ]),
      capturedAt: '2026-01-01T00:00:00.000Z',
    })
    const changed = buildManifest({
      bank: { apiUrl: 'http://127.0.0.1:9077', bankId: 'unit-bank' },
      pageTreeHash: hashTree({ roots: [{ id: 'root', name: 'Root' }, { id: 'root-2', name: 'Root 2' }] }),
      statsHash,
      pageHashes: hashPageBodies([
        { id: 'p1', path: 'Root/P1', name: 'P1', body: 'one changed' },
        { id: 'p2', path: 'Root/P2', name: 'P2', body: 'two' },
        { id: 'p4', path: 'Root/P4', name: 'P4', body: 'four' },
      ]),
      capturedAt: '2026-01-02T00:00:00.000Z',
    })
    const diff = diffSnapshots(base, changed)
    assert.equal(diff.ok, false)
    assert.equal(diff.rootHash.equal, false)
    assert.deepEqual(
      diff.changes.map((change) => `${change.type}:${change.id ?? ''}`),
      ['page-body:p1', 'page-removed:p3', 'page-added:p4', 'page-tree:'],
      'structured changes are stable and sorted by page id',
    )
    const bodyChange = diff.changes.find((change) => change.type === 'page-body')
    assert.equal(bodyChange.before, base.pageHashes.find((entry) => entry.id === 'p1').bodyHash)
    assert.equal(bodyChange.after, changed.pageHashes.find((entry) => entry.id === 'p1').bodyHash)
    assert.ok(
      diff.changes.every((change) => !('body' in change)),
      'diff changes carry hashes only, never page bodies',
    )
    assert.ok(!JSON.stringify(diff).includes('one changed'), 'diff output never leaks page bodies')

    const same = buildManifest({
      bank: { apiUrl: 'http://127.0.0.1:9077', bankId: 'unit-bank' },
      pageTreeHash,
      statsHash,
      pageHashes: base.pageHashes,
      capturedAt: '2026-02-01T00:00:00.000Z',
    })
    const sameDiff = diffSnapshots(base, same)
    assert.equal(sameDiff.ok, true, 'capturedAt is not content')
    assert.deepEqual(sameDiff.changes, [])
    assert.equal(sameDiff.rootHash.equal, true)

    const withRepo = buildManifest({
      bank: { apiUrl: 'http://127.0.0.1:9077', bankId: 'unit-bank' },
      repository: { repo: '/repos/x', headSha: 'abc1234' },
      pageTreeHash,
      statsHash,
      pageHashes: base.pageHashes,
      capturedAt: '2026-01-01T00:00:00.000Z',
    })
    const metadataDiff = diffSnapshots(base, withRepo)
    assert.equal(metadataDiff.ok, false)
    assert.deepEqual(metadataDiff.changes, [], 'metadata change is not a page change')
    assert.deepEqual(metadataDiff.metadata.map((entry) => entry.field), ['repository'])

    const withConfig = buildManifest({
      bank: { apiUrl: 'http://127.0.0.1:9077', bankId: 'unit-bank' },
      bankConfigHash: sha256Hex('{"dynamic_bank_id":false}'),
      pageTreeHash,
      statsHash,
      pageHashes: base.pageHashes,
      capturedAt: '2026-01-01T00:00:00.000Z',
    })
    const configDiff = diffSnapshots(base, withConfig)
    assert.equal(configDiff.ok, false)
    assert.deepEqual(configDiff.metadata.map((entry) => entry.field), ['bankConfigHash'])
  })

  await check('tampered, corrupt, reordered and body-smuggling snapshots are rejected', () => {
    const parsed = JSON.parse(readFileSync(strictFile, 'utf8'))
    const tamperedFile = join(scratch, 'snapshots', 'tampered.json')
    parsed.pageHashes[0].bodyHash = sha256Hex('tampered body')
    writeFileSync(tamperedFile, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
    assert.throws(() => readFingerprint(tamperedFile), /rootHash .* does not match the snapshot contents/)
    assert.throws(() => readSnapshot(tamperedFile), /rootHash .* does not match the snapshot contents/)
    assert.throws(() => readSnapshot(tamperedFile), /Re-capture the snapshot/)

    const corruptFile = join(scratch, 'snapshots', 'corrupt.json')
    writeFileSync(corruptFile, '{"schema": ', 'utf8')
    assert.throws(() => readFingerprint(corruptFile), /not valid JSON/)
    assert.throws(() => readSnapshot(corruptFile), /not valid JSON/)

    const unknownFile = join(scratch, 'snapshots', 'unknown-schema.json')
    writeFileSync(unknownFile, JSON.stringify({ ...JSON.parse(readFileSync(strictFile, 'utf8')), schema: 'other@9' }), 'utf8')
    assert.throws(() => readSnapshot(unknownFile), /unknown schema/)
    assert.throws(() => readFingerprint(unknownFile), /unknown schema/)

    const smuggled = JSON.parse(JSON.stringify(strictBaseline))
    smuggled.pageHashes[0].body = 'secret page body'
    assert.throws(() => validateManifest(smuggled), /unexpected key\(s\) "body"/)
    assert.throws(() => validateManifest(smuggled), /Page bodies are never stored/)

    const reordered = JSON.parse(JSON.stringify(strictBaseline))
    reordered.pageHashes = reordered.pageHashes.slice().reverse()
    assert.throws(() => validateManifest(reordered), /sorted by ascending id/)
  })

  await check('snapshot-store writes atomically under a temp dir and refuses invalid snapshots', () => {
    const file = join(scratch, 'store', 'nested', 'manifest.json')
    const manifest = buildManifest({
      bank: { apiUrl: 'http://127.0.0.1:9077', bankId: 'store-bank' },
      pageTreeHash: hashTree({ roots: [] }),
      statsHash: sha256Hex(canonicalJson({})),
      pageHashes: [],
      capturedAt: '2026-01-01T00:00:00.000Z',
    })
    assert.equal(writeSnapshot(file, manifest), file)
    const text = readFileSync(file, 'utf8')
    assert.ok(text.endsWith('\n'), 'pretty JSON with a trailing newline')
    assert.equal(readSnapshot(file).rootHash, manifest.rootHash)

    const before = readFileSync(file, 'utf8')
    assert.throws(
      () => writeSnapshot(file, { ...manifest, rootHash: 'f'.repeat(64) }),
      /rootHash .* does not match/,
      'an invalid snapshot never replaces a good file',
    )
    assert.equal(readFileSync(file, 'utf8'), before, 'the previous file is intact after a refused write')
  })

  await check('normalizePageBody and canonicalJson handle LF fast paths, lone CR, arrays, and undefined keys', () => {
    assert.equal(normalizePageBody('plain\nlf\nbody'), 'plain\nlf\nbody')
    assert.equal(normalizePageBody('crlf\r\nand\rlone'), 'crlf\nand\rlone')
    assert.equal(
      contentCanonicalJson({ z: 1, a: undefined, m: [true, undefined, { d: 2, c: 3 }, []] }),
      canonicalJson({ z: 1, a: undefined, m: [true, undefined, { d: 2, c: 3 }, []] }),
    )
    assert.equal(contentCanonicalJson(undefined), 'null')
  })
} finally {
  await bank.close()
}

console.log(`snapshot: ${checkCount} checks passed`)

/**
 * Hermetic test of the explicit retained-document migration against a local
 * mock Hindsight server. No real bank is touched.
 *
 * Zero dependencies. Run with `node test/retained-migration.mjs`.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  buildRetainItem,
  manualReviewEntries,
  migrateRetainedDocuments,
  parseArgs,
  pendingCandidates,
} from '../scripts/migrate-retained-context.mjs'

const id = 'dsh:session-test:1-2'
const oldText = 'Session turn (dsh):\nUser: 继续\n<system-reminder>noise</system-reminder>\n\nAssistant: 完成。'
const cleanText = 'Session turn (dsh):\nUser: 继续\n\nAssistant: 完成。'
const backup = {
  version: 'dsh-hindsight-tuner/retained-context-audit@1',
  bank: 'scratch-bank',
  documents: [{
    id,
    original: {
      id,
      bank_id: 'scratch-bank',
      original_text: oldText,
      content_hash: 'hash-1',
      created_at: '2026-12-25T15:23:18+00:00',
      updated_at: '2026-12-25T15:23:18+00:00',
      tags: ['harness:dsh', 'source:chat', 'source:session'],
      document_metadata: { source: 'chat', harness: 'dsh', session_id: 'test-session' },
      observation_scopes: 'shared',
      retain_params: {
        context: 'conversation between the user and you',
        metadata: { source: 'chat', harness: 'dsh', session_id: 'test-session' },
        strategy: 'conversation',
        event_date: '2026-12-25T15:01:23.937000+00:00',
        observation_scopes: 'shared',
      },
    },
    analysis: { action: 'clean-candidate', detectedMarkers: ['system-reminder'], removedChars: oldText.length - cleanText.length },
    cleanedText: cleanText,
  }],
}

const item = buildRetainItem(backup.documents[0])
assert.equal(item.content, cleanText)
assert.equal(item.document_id, id)
assert.equal(item.timestamp, '2026-12-25T15:01:23.937000+00:00')
assert.equal(item.context, 'conversation between the user and you')
assert.equal(item.strategy, 'conversation')
assert.deepEqual(item.tags, ['harness:dsh', 'source:chat', 'source:session'])
assert.deepEqual(item.metadata, { source: 'chat', harness: 'dsh', session_id: 'test-session' })
assert.equal(item.observation_scopes, 'shared')
assert.equal(pendingCandidates(backup).length, 1)
assert.equal(pendingCandidates(backup, { doc: 'other' }).length, 0)
assert.equal(pendingCandidates(backup, { limit: 0 }).length, 1)
const manualBackup = {
  ...backup,
  documents: [
    ...backup.documents,
    {
      id: 'dsh:session-goal-only:1-2',
      analysis: { action: 'manual-review', emptyUser: true },
      original: { original_text: 'Session turn (dsh):\nUser: <goal_round>only</goal_round>\nAssistant: 完成。' },
      cleanedText: null,
    },
  ],
}
assert.equal(pendingCandidates(manualBackup).length, 1, 'manual-review docs are excluded from migration')
assert.deepEqual(manualReviewEntries(manualBackup), [
  { id: 'dsh:session-goal-only:1-2', reason: 'User segment is empty after cleaning', emptyUser: true },
])
assert.throws(() => buildRetainItem({ ...backup.documents[0], analysis: { action: 'manual-review' } }), /not a clean-candidate/)
assert.deepEqual(parseArgs(['--backup', 'b.json', '--bank', 'x', '--confirm', 'x', '--apply', '--limit', '2', '--json']), {
  backup: 'b.json', bank: 'x', confirm: 'x', apply: true, doc: '', limit: 2, json: true, help: false,
})
assert.throws(() => parseArgs(['--nope']), /unknown argument/)

let documents = new Map()
let calls = []
let failCleanRetain = false
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const prefix = '/v1/default/banks/scratch-bank'
    calls.push(`${req.method} ${url.pathname.replace(prefix, '')}`)
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && url.pathname === `${prefix}/documents/${encodeURIComponent(id)}`) {
      const doc = documents.get(id)
      return doc ? json(200, doc) : json(404, { detail: 'Not Found' })
    }
    if (req.method === 'DELETE' && url.pathname === `${prefix}/documents/${encodeURIComponent(id)}`) {
      const existed = documents.delete(id)
      return existed ? json(200, { deleted: true }) : json(404, { detail: 'Not Found' })
    }
    if (req.method === 'POST' && url.pathname === `${prefix}/memories`) {
      const body = JSON.parse(raw)
      const value = body.items[0]
      if (failCleanRetain && value.content === cleanText) return json(500, { detail: 'clean extraction failed' })
      documents.set(value.document_id, {
        id: value.document_id,
        bank_id: 'scratch-bank',
        original_text: value.content,
        content_hash: 'new-hash',
        tags: value.tags,
        document_metadata: value.metadata,
        retain_params: { context: value.context, strategy: value.strategy, event_date: value.timestamp, observation_scopes: value.observation_scopes },
      })
      return json(200, { results: [{ id: 'unit-1' }] })
    }
    json(404, { detail: 'Not Found' })
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const apiUrl = `http://127.0.0.1:${server.address().port}`
const originalDoc = {
  ...backup.documents[0].original,
  bank_id: 'scratch-bank',
}
try {
  // Success: delete old, retain clean candidate with the original metadata.
  documents = new Map([[id, { ...originalDoc }]])
  calls = []
  const result = await migrateRetainedDocuments({ apiUrl, apiToken: undefined, bankId: 'scratch-bank', backup })
  assert.equal(result.migrated, 1)
  assert.equal(result.failed, 0)
  assert.deepEqual(calls, [
    `GET /documents/${encodeURIComponent(id)}`,
    `DELETE /documents/${encodeURIComponent(id)}`,
    'POST /memories',
    `GET /documents/${encodeURIComponent(id)}`,
  ])
  assert.equal(documents.get(id).original_text, cleanText)

  // A repeated run is idempotent: an already-clean document is not rewritten.
  calls = []
  const repeated = await migrateRetainedDocuments({ apiUrl, apiToken: undefined, bankId: 'scratch-bank', backup })
  assert.equal(repeated.migrated, 0)
  assert.equal(repeated.alreadyClean, 1)
  assert.equal(repeated.failed, 0)
  assert.deepEqual(calls, [`GET /documents/${encodeURIComponent(id)}`], 'already-clean is a single read, no delete/retain')

  // Refuse to overwrite a document whose current text is not the backup text.
  documents = new Map([[id, { ...originalDoc, original_text: 'changed elsewhere' }]])
  calls = []
  const changed = await migrateRetainedDocuments({ apiUrl, apiToken: undefined, bankId: 'scratch-bank', backup })
  assert.equal(changed.migrated, 0)
  assert.match(changed.results[0].error, /differs from backup/)
  assert.deepEqual(calls, [`GET /documents/${encodeURIComponent(id)}`])
  assert.equal(documents.get(id).original_text, 'changed elsewhere')

  // A failed clean retain attempts rollback of the original document.
  documents = new Map([[id, { ...originalDoc }]])
  calls = []
  failCleanRetain = true
  const failed = await migrateRetainedDocuments({ apiUrl, apiToken: undefined, bankId: 'scratch-bank', backup })
  assert.equal(failed.migrated, 0)
  assert.equal(failed.results[0].restored, true)
  assert.match(failed.results[0].error, /clean retain failed/)
  assert.equal(documents.get(id).original_text, oldText)
  assert.equal(calls.filter((call) => call === 'POST /memories').length, 2, 'one failed clean retain + one restore')
} finally {
  await new Promise((resolve) => server.close(resolve))
}

console.log('retained-migration: all checks passed')

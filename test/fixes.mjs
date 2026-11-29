import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

import {
  bootstrapCodingBank,
  codingBankManifest,
  pageTriggerFromConfig,
  retainMemories,
} from '../lib/http-client.js'
import { appliedDrift, revertTuning, tunerDir } from '../lib/config-file.js'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fixes-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

// --- page trigger translation -------------------------------------------------
assert.deepEqual(pageTriggerFromConfig({ pageTriggerType: 'cron', pageTriggerCron: '0 3 * * *' }), { refresh_cron: '0 3 * * *' })
assert.deepEqual(pageTriggerFromConfig({ pageTriggerType: 'cron' }), { refresh_cron: '0 3 * * *' })
assert.deepEqual(pageTriggerFromConfig({ pageTriggerType: 'threshold' }), { refresh_after_consolidation: true })
assert.equal(pageTriggerFromConfig({ pageTriggerType: 'manual' }), null)
assert.equal(pageTriggerFromConfig({ pageTriggerType: 'none' }), null)
assert.equal(pageTriggerFromConfig({}), null)
console.log('ok page trigger translation')

// --- bank manifest shapes -----------------------------------------------------
const manifest = codingBankManifest('demo', { pageTriggerType: 'cron', pageTriggerCron: '0 3 * * *', observationScopes: 'per_source' })
assert.equal(manifest.page_trigger_type, undefined, 'flat page_trigger_type is not sent')
assert.deepEqual(manifest.page_default_trigger, { refresh_cron: '0 3 * * *' })
assert.deepEqual(manifest.observation_scopes, 'per_source')
for (const name of ['git', 'conversation', 'document']) {
  assert.equal(typeof manifest.retain_strategies?.[name], 'object', `${name} strategy is config overrides`)
  assert.match(manifest.retain_strategies[name].retain_mission, /demo/)
}
console.log('ok bank manifest shapes')

// --- bootstrap: bank config, page creation trigger, existing page reconcile ---
const requests = []
const managedPages = [
  { name: 'Architecture', id: 'node-arch', mental_model_id: 'mm-arch', trigger: { refresh_cron: '0 3 * * *' }, kind: 'page' },
  { name: 'Conventions', id: 'node-conv', mental_model_id: 'mm-conv', trigger: {}, kind: 'page' },
  { name: 'Component Map', id: 'node-map', mental_model_id: 'mm-map', trigger: {}, kind: 'page' },
  { name: 'Key Decisions', id: 'node-dec', mental_model_id: 'mm-dec', trigger: { refresh_after_consolidation: false }, kind: 'page' },
]
const mock = createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : null
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({ method: req.method, path: url.pathname, body })
    const route = url.pathname.replace(/^\/v1\/default\/banks\/[^/]+/, '')
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET' && route === '/config') {
      res.end(JSON.stringify({ overrides: {} }))
      return
    }
    if (req.method === 'POST' && route === '/import') {
      res.end(JSON.stringify({ imported: true }))
      return
    }
    if (req.method === 'GET' && route === '/pages/tree') {
      res.end(JSON.stringify({ roots: managedPages }))
      return
    }
    if (req.method === 'PATCH' && route.startsWith('/mental-models/')) {
      res.end(JSON.stringify({ id: route.slice('/mental-models/'.length) }))
      return
    }
    if (req.method === 'POST' && route === '/pages') {
      res.end(JSON.stringify({ page_id: 'node-new', id: 'node-new' }))
      return
    }
    if (req.method === 'POST' && route === '/memories') {
      res.end(JSON.stringify({ operation_id: 'op-retain', accepted: true }))
      return
    }
    res.statusCode = 404
    res.end('{"detail":"unexpected route"}')
  })
})
await new Promise((resolve, reject) => {
  mock.once('error', reject)
  mock.listen(0, '127.0.0.1', resolve)
})
const apiUrl = `http://127.0.0.1:${mock.address().port}`
try {
  const boot = await bootstrapCodingBank({
    apiUrl,
    bankId: 'test-bank',
    project: 'demo',
    config: { pageTriggerType: 'cron', pageTriggerCron: '0 3 * * *', observationScopes: 'per_source' },
  })
  assert.equal(boot.ok, true, boot.error ?? 'bootstrap ok')
  assert.equal(boot.configSynced, true)
  assert.equal(boot.createdPages.length, 0, 'all managed pages already exist')
  assert.equal(boot.triggersSynced, 3, 'only pages whose trigger differs are patched')
  const importReq = requests.find((entry) => entry.path === '/v1/default/banks/test-bank/import')
  assert.ok(importReq, 'bank config import was sent')
  assert.deepEqual(importReq.body.bank.page_default_trigger, { refresh_cron: '0 3 * * *' })
  assert.equal(importReq.body.bank.page_trigger_type, undefined)
  assert.equal(importReq.body.bank.retain_strategies.git.retain_mission.includes('demo'), true)
  const patches = requests.filter((entry) => entry.method === 'PATCH' && entry.path.startsWith('/v1/default/banks/test-bank/mental-models/'))
  assert.deepEqual(patches.map((entry) => entry.path.split('/').at(-1)).sort(), ['mm-conv', 'mm-dec', 'mm-map'])
  assert.deepEqual(patches[0].body, { trigger: { refresh_cron: '0 3 * * *' } })
  console.log('ok bootstrap page trigger + manifest import')

  const retained = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      retained.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.setHeader('content-type', 'application/json')
      res.end('{"operation_id":"op-1","accepted":true}')
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const res = await retainMemories({
      apiUrl: `http://127.0.0.1:${server.address().port}`,
      bankId: 'test-bank',
      tags: ['source:chat', 'harness:dsh'],
      items: [{ content: 'Remember this', strategy: 'conversation', tags: ['source:manual'] }],
      observationScopes: 'per_source',
    })
    assert.equal(res.ok, true)
    assert.equal(retained.length, 1)
    assert.equal(retained[0].tags, undefined, 'top-level tags are not sent (server ignores them)')
    assert.deepEqual(retained[0].items[0].tags.sort(), ['harness:dsh', 'source:chat', 'source:manual'])
    assert.equal(retained[0].items[0].strategy, 'conversation')
    assert.ok(Array.isArray(retained[0].items[0].observation_scopes))
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  console.log('ok retain payload contract')
} finally {
  await new Promise((resolve) => mock.close(resolve))
}

// --- applied drift vs revert ------------------------------------------------
process.env.DSH_HOME = join(scratch, 'dsh-home')
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
const stateDir = tunerDir()
mkdirSync(stateDir, { recursive: true })
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({ autoInject: 'recall', observationScopes: 'per_source' }, null, 2))
writeFileSync(join(stateDir, 'state.json'), JSON.stringify({
  applied: {
    autoInject: { value: 'pages', had: false, previous: null },
    observationScopes: { value: 'per_source', had: false, previous: null },
  },
  journal: null,
  autoTune: null,
  updatedAt: '2026-11-29T04:36:09.024Z',
}, null, 2))
const drift = appliedDrift()
assert.equal(drift.length, 1, 'only the externally changed key is drifted')
assert.equal(drift[0].path, 'autoInject')
assert.equal(drift[0].applied, 'pages')
assert.equal(drift[0].current, 'recall')
const dry = revertTuning({ dryRun: true })
assert.ok(dry.reverted.some((entry) => entry.path === 'observationScopes'), 'unchanged applied keys are still revertable')
assert.ok(dry.skipped.some((entry) => entry.path === 'autoInject'), 'a diverged key is skipped by revert')
writeFileSync(process.env.HINDSIGHT_CONFIG, JSON.stringify({ autoInject: 'pages', observationScopes: 'per_source' }, null, 2))
assert.equal(appliedDrift().length, 0, 'drift clears when the value matches what the plugin wrote')
console.log('ok applied drift reconciliation')

console.log('fixes: all checks passed')

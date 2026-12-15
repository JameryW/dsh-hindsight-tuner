#!/usr/bin/env node
/**
 * Reliability regression test for the durable retain outbox (v0.23 "Reliable
 * Memory Runtime").
 *
 * The failure this suite pins: session turns were retained from an in-process
 * queue. If DSH was killed, or the HTTP request timed out, the turns that had
 * already been composed were gone and the watermark had already moved past them —
 * the agent believed it had written memory that never existed. The outbox makes
 * the turn range durable before the watermark moves, and a dispatcher replays it
 * until the backend confirms it.
 *
 * Everything runs offline against a local `node:http` mock Hindsight server plus
 * scratch child processes that read a throwaway `DSH_HOME`/`HINDSIGHT_CONFIG` and
 * the test knobs in `HINDSIGHT_TUNER_OUTBOX_*` (see lib/retention/index.js). No
 * real daemon, no network, Windows-safe (no POSIX-only calls, no chmod).
 *
 * Coverage:
 *   0. state machine, stable operation identity, atomic dedupe, config defaults
 *   a. child enqueues against a dead server then SIGKILL -> recovery delivers both
 *   b. HTTP 500 + request timeout -> exponential retry -> delivered, no loss
 *   c. crash after the server recorded the write -> same document_id re-sent,
 *      one operation record, eventually APPLIED
 *   d. non-retryable 4xx -> DEAD_LETTER, one attempt, journal names it
 *   e. async ACK -> ACCEPTED persisted -> operations polling -> APPLIED
 *   f. capture watermark survives a restart (no re-enqueue); applied watermark
 *      only moves after APPLIED
 *   g. unwritable outbox root -> journaled fallback to the in-memory path
 *   h. two processes enqueuing the same range -> exactly one operation file
 *
 * Zero dependencies. Run with `node test/reliability.mjs`.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { waitFor } from './wait.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-reliability-'))
const homeDir = join(scratch, 'home')
const configPath = join(scratch, 'coding-agent.json')
const workDir = join(scratch, 'workspace')
const childScript = join(scratch, 'child-retain.mjs')
const BANK = 'reliability-bank'

mkdirSync(workDir, { recursive: true })

const ENV_KEYS = [
  'DSH_HOME',
  'HOME',
  'USERPROFILE',
  'HINDSIGHT_CONFIG',
  'HINDSIGHT_DIAG_FILE',
  'HINDSIGHT_API_URL',
  'HINDSIGHT_API_TOKEN',
  'HINDSIGHT_API_PORT',
  'HINDSIGHT_BANK_ID',
  'HINDSIGHT_AUTO_INJECT',
  'HINDSIGHT_DISABLED',
  'HINDSIGHT_RETAIN_SESSIONS',
  'HINDSIGHT_DISABLE_HOOKS',
  'HINDSIGHT_TUNER_OUTBOX_DIR',
  'HINDSIGHT_TUNER_OUTBOX_STALE_MS',
  'HINDSIGHT_TUNER_OUTBOX_BACKOFF_MS',
  'HINDSIGHT_TUNER_OUTBOX_POLL_MS',
  'HINDSIGHT_TUNER_OUTBOX_TIMEOUT_MS',
  'HINDSIGHT_TUNER_OUTBOX_UNKNOWN_POLLS',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_WEB_URL',
]
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

// Isolate the environment BEFORE importing any plugin module, so the journal and
// every scratch path land inside this test's temp directory.
process.env.DSH_HOME = homeDir
process.env.HINDSIGHT_CONFIG = configPath
delete process.env.HINDSIGHT_API_URL
delete process.env.HINDSIGHT_API_TOKEN
delete process.env.HINDSIGHT_API_PORT
delete process.env.HINDSIGHT_BANK_ID
delete process.env.HINDSIGHT_DISABLED
delete process.env.HINDSIGHT_RETAIN_SESSIONS
delete process.env.HINDSIGHT_DISABLE_HOOKS
delete process.env.DSH_PROFILE
delete process.env.DSH_PROFILE_DIR
delete process.env.DSH_WEB_URL

const outbox = await import('../lib/retention/outbox.js')
const watermarkStore = await import('../lib/retention/watermark.js')
const { createRetainDispatcher, isRetryableRetainStatus, backoffDelayMs } = await import('../lib/retention/dispatcher.js')
const { createMemoryLane } = await import('../lib/memory-lane.js')
const { flushJournal } = await import('../lib/log.js')
const { normalizeConfig } = await import('../index.js')
const { validateSettings } = await import('../lib/validate.js')

const {
  RETAIN_OPERATION_SCHEMA,
  bankHash,
  canTransition,
  enqueueOperation,
  hashPayload,
  listOperations,
  operationIdFor,
  wireOperationId,
  outboxStats,
  readOperationFile,
  retentionRoot,
  transitionOperation,
} = outbox
const { readSessionWatermark } = watermarkStore

let checks = 0
const runningChildren = new Set()

async function check(name, body) {
  try {
    await body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

// ---------------------------------------------------------------------------
// Scratch helpers
// ---------------------------------------------------------------------------

function freshOutbox(name) {
  const root = join(scratch, 'outboxes', name)
  rmSync(root, { recursive: true, force: true })
  return root
}

function writeConfig({ apiUrl, bankId = BANK }) {
  writeFileSync(configPath, JSON.stringify({
    serverMode: 'self-hosted',
    apiUrl,
    bankId,
    dynamicBankId: false,
    retainSessions: true,
    autoInject: 'none',
    manageBankConfig: false,
  }, null, 2))
}

function bankDirOf(root, bankId = BANK) {
  return join(root, bankHash(bankId))
}

function operationFiles(bankDir) {
  try {
    return readdirSync(join(bankDir, 'ops')).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return []
  }
}

function readOperationAt(bankDir, file) {
  const result = readOperationFile(join(bankDir, 'ops', file))
  assert.equal(result.ok, true, `operation file ${file} is readable JSON`)
  return result.operation
}

function readOperationList(bankDir) {
  return listOperations(bankDir, { journal: false }).operations.map((entry) => entry.operation)
}

function readJournal() {
  flushJournal()
  try {
    return readFileSync(join(homeDir, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl'), 'utf8')
  } catch {
    return ''
  }
}

/** Release an ephemeral loopback port and return it; the child uses it as a dead URL. */
async function reserveDeadPort() {
  const server = createServer()
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  await new Promise((done) => server.close(done))
  return port
}

function sessionEventsFor(turns) {
  const events = []
  for (let index = 1; index <= turns; index += 1) {
    const base = (index - 1) * 2
    events.push({
      type: 'user/message',
      seq: base + 1,
      time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: `user turn ${index} please remember the budget invariant` }] },
    })
    events.push({
      type: 'assistant/message',
      seq: base + 2,
      time: Date.now(),
      data: { message: { role: 'assistant', content: [{ type: 'text', text: `assistant turn ${index} fixed the budget invariant in lib/tokens.js` }] } },
    })
  }
  return events
}

function documentIdsFor(sessionId, turns) {
  const ids = []
  for (let index = 1; index <= turns; index += 1) {
    ids.push(`dsh:${sessionId}:${(index - 1) * 2 + 1}-${(index - 1) * 2 + 2}`)
  }
  return ids
}

function payloadFor(documentIds) {
  return documentIds.map((documentId) => ({
    content: `Session turn (fixture): assistant fixed ${documentId}`,
    context: 'conversation between the user and the coding agent',
    document_id: documentId,
    metadata: { source: 'chat', harness: 'dsh' },
  }))
}

// ---------------------------------------------------------------------------
// Mock Hindsight server
// ---------------------------------------------------------------------------

function respondJson(res, status, payload) {
  if (!res || res.destroyed || res.writableEnded) return
  try {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  } catch {
    // The client aborted (timeout test); writing to it is not an error here.
  }
}

async function createMockServer() {
  const state = {
    mode: 'ok-sync',
    posts: [],
    documents: new Map(),
    held: [],
    operations: [],
    polls: 0,
    onPost: null,
    onOperations: null,
  }

  function defaultPost(res) {
    if (state.mode === 'ok-async') {
      respondJson(res, 200, { operation_id: state.nextOperationId ?? 'op-async-1' })
      return
    }
    if (state.mode === 'http-500') {
      respondJson(res, 500, { detail: 'temporary failure' })
      return
    }
    if (state.mode === 'http-400') {
      respondJson(res, 400, { detail: 'bad request' })
      return
    }
    if (state.mode === 'timeout') {
      state.held.push(res)
      return
    }
    // ok-sync: acknowledged without an async operation id -> APPLIED at once.
    respondJson(res, 200, {})
  }

  const server = createServer((req, res) => {
    // A client that timed out (or a child killed mid-request) can leave a response
    // whose socket is gone; a late write then emits 'error'. The mock is a fixture,
    // not a subject under test, so those transport errors are ignored.
    res.on('error', () => {})
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      let pathname = String(req.url ?? '/')
      try {
        pathname = new URL(req.url, 'http://127.0.0.1').pathname
      } catch {
        // Keep the raw path; it will simply not match a route.
      }
      if (req.method === 'POST' && pathname.endsWith('/memories')) {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body = {}
        try {
          body = raw ? JSON.parse(raw) : {}
        } catch {
          body = {}
        }
        const ids = Array.isArray(body.items)
          ? body.items.map((item) => item?.document_id).filter((id) => typeof id === 'string' && id)
          : []
        for (const id of ids) state.documents.set(id, (state.documents.get(id) ?? 0) + 1)
        state.posts.push({ at: Date.now(), ids, body })
        if (typeof state.onPost === 'function') {
          state.onPost({ res, state, body, ids })
          return
        }
        defaultPost(res)
        return
      }
      if (req.method === 'GET' && pathname.endsWith('/operations')) {
        state.polls += 1
        if (typeof state.onOperations === 'function') {
          state.onOperations({ res, state })
          return
        }
        respondJson(res, 200, { operations: state.operations })
        return
      }
      respondJson(res, 404, { detail: 'not found' })
    })
  })

  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  return {
    state,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const held of state.held) {
        try { held.destroy() } catch { /* already gone */ }
      }
      state.held.length = 0
      server.closeAllConnections?.()
      await new Promise((done) => server.close(done))
    },
  }
}

// ---------------------------------------------------------------------------
// Scratch child processes
// ---------------------------------------------------------------------------

const CHILD_SOURCE = `
import { createInterface } from 'node:readline'
import { createMemoryLane } from ${JSON.stringify(pathToFileURL(join(ROOT, 'lib', 'memory-lane.js')).href)}

const turns = Number(process.env.TEST_TURNS ?? 1)
const sessionId = process.env.TEST_SESSION_ID
const cwd = process.env.TEST_CWD
const events = []

function addTurn(index) {
  const base = (index - 1) * 2
  events.push({
    type: 'user/message',
    seq: base + 1,
    time: Date.now(),
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'user turn ' + index + ' please remember the budget invariant' }] },
  })
  events.push({
    type: 'assistant/message',
    seq: base + 2,
    time: Date.now(),
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'assistant turn ' + index + ' fixed the budget invariant in lib/tokens.js' }] } },
  })
}

const lane = createMemoryLane({
  allowMemoryRetain: true,
  retainOutbox: true,
  sourceKind: 'plugin:hindsight',
  observationScopes: 'per_source',
})

async function main() {
  if (process.env.TEST_BARRIER === '1') {
    const rl = createInterface({ input: process.stdin })
    process.stdout.write('READY\\n')
    await new Promise((resolve) => rl.once('line', resolve))
  }
  const results = []
  for (let index = 1; index <= turns; index += 1) {
    addTurn(index)
    const agent = { session: { header: { id: sessionId, cwd, origin: 'main' }, snapshotEvents: () => events } }
    results.push(lane.retainSessionTurns(agent, { shouldRetain: () => true }))
  }
  process.stdout.write('RESULT ' + JSON.stringify(results) + '\\n')
  if (process.env.TEST_HOLD === '1') {
    setInterval(() => {}, 1000)
  } else {
    setTimeout(() => process.exit(0), 50)
  }
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\\n')
  process.exit(1)
})
`
writeFileSync(childScript, CHILD_SOURCE)

function childEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of ENV_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(extra, key)) delete env[key]
  }
  env.DSH_HOME = homeDir
  env.HINDSIGHT_CONFIG = configPath
  env.HINDSIGHT_TUNER_OUTBOX_STALE_MS = '25'
  env.HINDSIGHT_TUNER_OUTBOX_BACKOFF_MS = '15'
  env.HINDSIGHT_TUNER_OUTBOX_POLL_MS = '15'
  env.HINDSIGHT_TUNER_OUTBOX_TIMEOUT_MS = '300'
  env.TEST_CWD = workDir
  Object.assign(env, extra)
  return env
}

/** Spawn the scratch child and expose line-based synchronisation. */
function startChild(extraEnv = {}) {
  const child = spawn(process.execPath, [childScript], {
    env: childEnv(extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  runningChildren.add(child)
  let stdoutBuffer = ''
  let stderrText = ''
  const lines = []
  const waiters = []
  const exited = new Promise((done) => {
    child.on('close', (code, signal) => {
      runningChildren.delete(child)
      done({ code, signal })
    })
  })
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString('utf8')
    let newline = stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline)
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      lines.push(line)
      for (const waiter of [...waiters]) {
        if (!line.startsWith(waiter.prefix)) continue
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(line)
      }
      newline = stdoutBuffer.indexOf('\n')
    }
  })
  child.stderr.on('data', (chunk) => { stderrText += chunk.toString('utf8') })

  function waitForLine(prefix, timeoutMs = 15_000) {
    const existing = lines.find((line) => line.startsWith(prefix))
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolveLine, rejectLine) => {
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        rejectLine(new Error(`child did not print ${JSON.stringify(prefix)} within ${timeoutMs}ms (stderr: ${stderrText.trim()})`))
      }, timeoutMs)
      const waiter = {
        prefix,
        resolve(line) {
          clearTimeout(timer)
          resolveLine(line)
        },
      }
      waiters.push(waiter)
    })
  }

  return {
    child,
    lines,
    waitForLine,
    get stderr() { return stderrText },
    exited,
    kill(signal = 'SIGKILL') {
      try { child.kill(signal) } catch { /* already exited */ }
    },
    async waitExit(timeoutMs = 15_000) {
      let timer = null
      const timeout = new Promise((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ code: null, signal: 'test-timeout' }), timeoutMs)
      })
      const result = await Promise.race([exited, timeout])
      clearTimeout(timer)
      return result
    },
  }
}

/** Shared cleanup for every child this test starts (assertion failures included). */
function killChildren() {
  for (const child of runningChildren) {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
  runningChildren.clear()
}

// ---------------------------------------------------------------------------
// 0. Contract: state machine, identity, atomic dedupe, config defaults
// ---------------------------------------------------------------------------

try {
  await check('state machine rejects backwards and unknown transitions', () => {
    const base = {
      schema: RETAIN_OPERATION_SCHEMA,
      operationId: 'op-fixture',
      bankId: BANK,
      payload: [],
      attempts: [],
      retryCount: 0,
      state: 'PENDING',
    }
    assert.equal(canTransition('PENDING', 'DISPATCHING'), true)
    assert.equal(canTransition('DISPATCHING', 'ACCEPTED'), true)
    assert.equal(canTransition('ACCEPTED', 'APPLIED'), true)
    assert.equal(canTransition('DISPATCHING', 'APPLIED'), true)
    assert.equal(canTransition('DISPATCHING', 'PENDING'), true, 'stale dispatch recovery re-queues')
    assert.equal(canTransition('RETRY_WAIT', 'DISPATCHING'), true)
    assert.equal(canTransition('ACCEPTED', 'ACCEPTED'), true, 'poll refresh is idempotent')
    assert.equal(canTransition('PENDING', 'PENDING'), true, 'a deferred operation refreshes its retry deadline')
    assert.equal(canTransition('PENDING', 'APPLIED'), false, 'APPLIED needs a real send or ack')
    assert.equal(canTransition('PENDING', 'ACCEPTED'), false, 'no ack without a send')
    assert.equal(canTransition('APPLIED', 'DISPATCHING'), false, 'terminal state has no exit')
    assert.equal(canTransition('DEAD_LETTER', 'RETRY_WAIT'), false)
    assert.equal(canTransition('PENDING', 'NOPE'), false)
    assert.throws(() => transitionOperation(base, 'APPLIED'), /illegal retain operation transition/)
    assert.throws(() => transitionOperation(base, 'UNKNOWN'), /unknown retain operation state/)
    assert.throws(() => transitionOperation({ ...base, state: 'DEAD_LETTER' }, 'PENDING'), /illegal/)
    const dispatching = transitionOperation(base, 'DISPATCHING')
    assert.equal(dispatching.state, 'DISPATCHING')
    assert.notEqual(dispatching.updatedAt, base.updatedAt, 'a transition stamps updatedAt')
    const accepted = transitionOperation(dispatching, 'ACCEPTED')
    const applied = transitionOperation(accepted, 'APPLIED')
    assert.equal(applied.state, 'APPLIED')
    assert.throws(() => transitionOperation(applied, 'RETRY_WAIT'), /illegal/)
  })

  await check('operation identity is a pure function of bank + sorted document ids', () => {
    const left = operationIdFor({ bankId: BANK, documentIds: ['dsh:s:3-4', 'dsh:s:1-2'] })
    const right = operationIdFor({ bankId: BANK, documentIds: ['dsh:s:1-2', 'dsh:s:3-4', 'dsh:s:1-2'] })
    assert.equal(left, right, 'document id order and duplication do not change the id')
    assert.match(left, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'operation ids are UUIDs: the API validates operation_id as one')
    assert.equal(wireOperationId(left), left, 'a UUID id goes on the wire unchanged')
    assert.match(wireOperationId('op-legacy'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'a legacy op-<hex> id is sent as a UUID')
    assert.equal(wireOperationId('op-legacy'), wireOperationId('op-legacy'), 'the legacy mapping is deterministic')
    assert.notEqual(left, operationIdFor({ bankId: 'another-bank', documentIds: ['dsh:s:1-2', 'dsh:s:3-4'] }))
    assert.notEqual(left, operationIdFor({ bankId: BANK, documentIds: ['dsh:s:1-2'] }))
    const a = hashPayload([{ document_id: 'd1', content: 'x', metadata: { a: 1, b: 2 } }])
    const b = hashPayload([{ document_id: 'd1', content: 'x', metadata: { b: 2, a: 1 } }])
    assert.equal(a, b, 'payload hashing is canonical (key order independent)')
    assert.notEqual(a, hashPayload([{ document_id: 'd1', content: 'y', metadata: { a: 1, b: 2 } }]))
  })

  await check('enqueue is an atomic insert: the same range becomes one operation file', () => {
    const root = freshOutbox('dedupe')
    const sessionId = 'dedupe-session'
    const documentIds = documentIdsFor(sessionId, 1)
    const input = {
      bankId: BANK,
      cwd: workDir,
      apiUrl: 'http://127.0.0.1:9',
      sessionId,
      sourceEventRange: [1, 2],
      payload: payloadFor(documentIds),
      documentIds,
      tags: ['source:session', 'harness:dsh'],
      strategy: 'conversation',
      observationScopes: 'per_source',
      maxRetries: 3,
      turns: 1,
      root,
    }
    const first = enqueueOperation(input)
    const second = enqueueOperation({ ...input, payload: payloadFor(documentIds).map((item) => ({ ...item, content: `${item.content} (re-derived)` })) })
    assert.equal(first.deduped, false)
    assert.equal(second.deduped, true, 'the second writer finds the existing operation')
    assert.equal(second.operation.operationId, first.operation.operationId)
    assert.equal(second.operation.payloadHash, first.operation.payloadHash, 'the first durable payload wins')
    const bankDir = bankDirOf(root)
    assert.equal(operationFiles(bankDir).length, 1)
    const stored = readOperationAt(bankDir, operationFiles(bankDir)[0])
    assert.equal(stored.state, 'PENDING')
    assert.equal(stored.maxRetries, 3)
    assert.deepEqual(stored.documentIds, documentIds)
    assert.equal(stored.apiToken, undefined, 'no credential is ever persisted')
    assert.equal(JSON.stringify(stored).includes('apiToken'), false)
  })

  await check('retry classification and exponential backoff are deterministic', () => {
    assert.equal(isRetryableRetainStatus(0), true, 'transport/timeout is retryable')
    assert.equal(isRetryableRetainStatus(500), true)
    assert.equal(isRetryableRetainStatus(503), true)
    assert.equal(isRetryableRetainStatus(408), true)
    assert.equal(isRetryableRetainStatus(429), true)
    assert.equal(isRetryableRetainStatus(400), false)
    assert.equal(isRetryableRetainStatus(401), false)
    assert.equal(isRetryableRetainStatus(404), false)
    assert.equal(backoffDelayMs(1, { baseMs: 800 }), 800)
    assert.equal(backoffDelayMs(2, { baseMs: 800 }), 1600)
    assert.equal(backoffDelayMs(10, { baseMs: 800, capMs: 60_000 }), 60_000, 'backoff is capped')
  })

  await check('a disabled lane defers instead of spinning or dropping the operation', async () => {
    const root = freshOutbox('deferred')
    const sessionId = 'deferred-session'
    const documentIds = documentIdsFor(sessionId, 1)
    enqueueOperation({
      bankId: BANK,
      cwd: workDir,
      apiUrl: 'http://127.0.0.1:9',
      sessionId,
      sourceEventRange: [1, 2],
      payload: payloadFor(documentIds),
      documentIds,
      root,
    })
    let resolved = 0
    const dispatcher = createRetainDispatcher({
      root,
      backoffBaseMs: 10,
      backoffCapMs: 5_000,
      resolveAuth: () => {
        resolved += 1
        return { disabled: true, reason: 'Hindsight is disabled for this workspace' }
      },
    })
    await dispatcher.start()
    // A bounded flush must return promptly, not spin on a permanently deferred row.
    assert.equal(await dispatcher.flush({ timeoutMs: 500 }), true)
    await new Promise((done) => setTimeout(done, 250))
    const operation = readOperationAt(bankDirOf(root), operationFiles(bankDirOf(root))[0])
    assert.equal(operation.state, 'PENDING', 'the operation is kept, not dead-lettered')
    assert.ok(operation.nextRetryAt, 'a retry deadline is scheduled')
    assert.match(String(operation.lastError), /disabled/)
    assert.ok(resolved <= 2, `the deferred operation is not in a busy loop (resolved ${resolved} times)`)
    dispatcher.stop()
  })

  await check('config: durable outbox defaults on and validates its retry ceiling', () => {
    const defaults = normalizeConfig({}, {})
    assert.equal(defaults.retainOutbox, true, 'durability is the default')
    assert.equal(defaults.retainOutboxMaxRetries, 5)
    const config = normalizeConfig({ retainOutbox: 'yes', retainOutboxMaxRetries: 99 }, {})
    const fields = validateSettings(config).issues.map((issue) => issue.field).sort()
    assert.deepEqual(fields, ['retainOutbox', 'retainOutboxMaxRetries'])
    assert.equal(validateSettings(normalizeConfig({ retainOutbox: false, retainOutboxMaxRetries: 20 }, {})).issues.length, 0)
  })

  // -------------------------------------------------------------------------
  // (a) SIGKILL with a dead server -> a new dispatcher delivers both operations
  // -------------------------------------------------------------------------
  await check('(a) a killed process still delivers every queued retain', async () => {
    const root = freshOutbox('crash-recovery')
    const deadUrl = `http://127.0.0.1:${await reserveDeadPort()}`
    writeConfig({ apiUrl: deadUrl })
    const sessionId = 'crash-session-a'
    const run = startChild({ TEST_SESSION_ID: sessionId, TEST_TURNS: '2', TEST_HOLD: '1', HINDSIGHT_TUNER_OUTBOX_DIR: root })
    const resultLine = await run.waitForLine('RESULT')
    const results = JSON.parse(resultLine.slice('RESULT '.length))
    assert.equal(results.length, 2)
    assert.equal(results[0].queued, 1, 'first turn is durably queued')
    assert.equal(results[1].queued, 1, 'second turn is durably queued')

    const bankDir = bankDirOf(root)
    assert.equal(operationFiles(bankDir).length, 2, 'two operations are on disk before the kill')

    run.kill('SIGKILL')
    const exit = await run.waitExit()
    assert.ok(
      exit.signal === 'SIGKILL' || (exit.signal === null && exit.code !== 0),
      `the child was actually killed, not a clean exit (signal=${String(exit.signal)}, code=${String(exit.code)})`,
    )

    const capture = readSessionWatermark(bankDir, sessionId)
    assert.equal(capture.captureWatermark, 4, 'the capture watermark moved past the composed range')
    assert.equal(capture.appliedWatermark, 0, 'nothing was applied while the server was down')

    const mock = await createMockServer()
    try {
      // The re-bound server is a different port: the operation carries its old
      // URL, so this also proves the token/URL are resolved at dispatch time.
      writeConfig({ apiUrl: mock.url })
      const dispatcher = createRetainDispatcher({
        root,
        resolveAuth: () => ({ apiUrl: mock.url }),
        staleDispatchMs: 25,
        backoffBaseMs: 15,
        pollIntervalMs: 15,
      })
      await dispatcher.start()
      assert.equal(await dispatcher.flush({ timeoutMs: 8000 }), true, 'flush reached a settled outbox')
      await waitFor(
        () => readOperationList(bankDir).every((operation) => operation.state === 'APPLIED'),
        { label: 'both recovered operations are APPLIED' },
      )
      assert.equal(operationFiles(bankDir).length, 2, 'recovery neither duplicated nor dropped operations')

      const delivered = mock.state.posts.flatMap((post) => post.ids).sort()
      assert.deepEqual(delivered, documentIdsFor(sessionId, 2).sort(), 'both turn ranges reached the backend exactly once')
      for (const documentId of documentIdsFor(sessionId, 2)) {
        assert.equal(mock.state.documents.get(documentId), 1, `${documentId} was delivered once`)
      }
      const stats = outboxStats(root)
      assert.equal(stats.totals.applied, 2)
      assert.equal(stats.totals.deadLetter, 0)
      assert.equal(readSessionWatermark(bankDir, sessionId).appliedWatermark, 4, 'applied watermark follows APPLIED')
      dispatcher.stop()
    } finally {
      await mock.close()
    }
  })

  // -------------------------------------------------------------------------
  // (b) HTTP 500 + timeout -> exponential retries -> delivered without loss
  // -------------------------------------------------------------------------
  await check('(b) 5xx and timeouts retry with backoff and still deliver', async () => {
    const root = freshOutbox('retry')
    const mock = await createMockServer()
    let attempts = 0
    mock.state.onPost = ({ res }) => {
      attempts += 1
      if (attempts === 1) {
        respondJson(res, 500, { detail: 'temporary failure' })
        return
      }
      if (attempts === 2) {
        // Hold past the dispatcher's send deadline so the client times out.
        const timer = setTimeout(() => respondJson(res, 200, {}), 400)
        timer.unref?.()
        return
      }
      respondJson(res, 200, {})
    }
    try {
      const sessionId = 'retry-session'
      const documentIds = documentIdsFor(sessionId, 1)
      const enqueued = enqueueOperation({
        bankId: BANK,
        cwd: workDir,
        apiUrl: mock.url,
        sessionId,
        sourceEventRange: [1, 2],
        payload: payloadFor(documentIds),
        documentIds,
        tags: ['source:session'],
        strategy: 'conversation',
        observationScopes: 'per_source',
        maxRetries: 5,
        root,
      })
      const bankDir = bankDirOf(root)
      const file = operationFiles(bankDir)[0]
      const dispatcher = createRetainDispatcher({
        root,
        resolveAuth: () => ({ apiUrl: mock.url }),
        backoffBaseMs: 20,
        backoffFactor: 2,
        dispatchTimeoutMs: 80,
        pollIntervalMs: 20,
        maxRetries: 5,
      })
      await dispatcher.start()
      assert.equal(await dispatcher.flush({ timeoutMs: 8000 }), true)
      // `flush` waits for work that is due now; a backoff timer is durable, so the
      // retries arrive shortly after and must be awaited rather than assumed.
      await waitFor(
        () => readOperationList(bankDir).every((entry) => entry.state === 'APPLIED'),
        { label: 'retries eventually reach APPLIED', attempts: 500, delay: 15 },
      )
      assert.equal(mock.state.posts.length, 3, 'two failures then the successful attempt')
      for (const post of mock.state.posts) {
        assert.deepEqual(post.ids, documentIds, 'every attempt re-sends the same document ids (idempotent)')
      }
      const operation = readOperationAt(bankDir, file)
      assert.equal(operation.state, 'APPLIED')
      assert.equal(operation.retryCount, 2, 'both retryable failures were counted')
      assert.equal(operation.attempts.filter((attempt) => attempt.outcome === 'retry').length, 2)
      assert.equal(operation.attempts.at(-1).outcome, 'applied')
      assert.equal(operation.operationId, enqueued.operation.operationId)
      dispatcher.stop()
    } finally {
      await mock.close()
    }
  })

  // -------------------------------------------------------------------------
  // (c) Crash after the server recorded the write -> one record, same document_id
  // -------------------------------------------------------------------------
  await check('(c) a crash after the server accepted re-sends the same document_id', async () => {
    const root = freshOutbox('idempotent')
    const mock = await createMockServer()
    let firstDelivery = true
    mock.state.onPost = ({ res, state }) => {
      if (firstDelivery) {
        firstDelivery = false
        // The request already reached the server (document recorded above); hold
        // the response so the child is killed while the send is still in flight.
        state.held.push(res)
        return
      }
      respondJson(res, 200, {})
    }
    try {
      const sessionId = 'idem-session'
      const documentId = documentIdsFor(sessionId, 1)[0]
      writeConfig({ apiUrl: mock.url })
      const run = startChild({ TEST_SESSION_ID: sessionId, TEST_TURNS: '1', TEST_HOLD: '1', HINDSIGHT_TUNER_OUTBOX_DIR: root })
      await run.waitForLine('RESULT')
      await waitFor(() => mock.state.documents.get(documentId) === 1, {
        label: 'the backend recorded the first delivery',
      })
      run.kill('SIGKILL')
      await run.waitExit()

      const bankDir = bankDirOf(root)
      assert.equal(operationFiles(bankDir).length, 1)
      const interrupted = readOperationAt(bankDir, operationFiles(bankDir)[0])
      assert.equal(interrupted.state, 'DISPATCHING', 'the killed process left the operation in flight')
      assert.equal(readSessionWatermark(bankDir, sessionId).appliedWatermark, 0, 'nothing was confirmed')

      // Recovery must wait out the stale window, re-queue, and send again.
      await new Promise((done) => setTimeout(done, 40))
      const dispatcher = createRetainDispatcher({
        root,
        resolveAuth: () => ({ apiUrl: mock.url }),
        staleDispatchMs: 5,
        backoffBaseMs: 5,
        pollIntervalMs: 5,
      })
      await dispatcher.start()
      assert.equal(await dispatcher.flush({ timeoutMs: 8000 }), true)
      const final = readOperationAt(bankDir, operationFiles(bankDir)[0])
      assert.equal(final.state, 'APPLIED')
      assert.equal(final.retryCount, 1, 'the interrupted attempt consumed one retry')
      assert.ok(final.attempts.some((attempt) => attempt.phase === 'stale-recovery'), 'recovery is recorded in the history')
      assert.equal(mock.state.posts.length, 2, 'the same operation was delivered twice, intentionally')
      for (const post of mock.state.posts) {
        assert.deepEqual(post.ids, [documentId], 'both deliveries carry the same document id')
      }
      assert.equal(mock.state.documents.get(documentId), 2, 'the server saw the same document id twice (its idempotency collapses it)')
      assert.equal(operationFiles(bankDir).length, 1, 'one operation record for one turn range')
      assert.equal(readSessionWatermark(bankDir, sessionId).appliedWatermark, 2)
      dispatcher.stop()
    } finally {
      await mock.close()
    }
  })

  // -------------------------------------------------------------------------
  // (d) Non-retryable 4xx -> DEAD_LETTER with a journal row
  // -------------------------------------------------------------------------
  await check('(d) a non-retryable 4xx is dead-lettered without retrying', async () => {
    const root = freshOutbox('deadletter')
    const mock = await createMockServer()
    mock.state.mode = 'http-400'
    try {
      const sessionId = 'deadletter-session'
      const documentIds = documentIdsFor(sessionId, 1)
      enqueueOperation({
        bankId: BANK,
        cwd: workDir,
        apiUrl: mock.url,
        sessionId,
        sourceEventRange: [1, 2],
        payload: payloadFor(documentIds),
        documentIds,
        root,
      })
      const bankDir = bankDirOf(root)
      const dispatcher = createRetainDispatcher({
        root,
        resolveAuth: () => ({ apiUrl: mock.url }),
        backoffBaseMs: 10,
        pollIntervalMs: 10,
      })
      await dispatcher.start()
      assert.equal(await dispatcher.flush({ timeoutMs: 5000 }), true)
      const operation = readOperationAt(bankDir, operationFiles(bankDir)[0])
      assert.equal(operation.state, 'DEAD_LETTER')
      assert.equal(operation.retryCount, 0, 'a permanent error does not consume the retry budget')
      assert.match(String(operation.lastError), /400/)
      assert.equal(mock.state.posts.length, 1, 'exactly one attempt was made')
      const journal = readJournal()
      assert.match(journal, /"event":"retain_outbox_dead_letter"/, 'the journal names the dead letter')
      dispatcher.stop()
    } finally {
      await mock.close()
    }
  })

  // -------------------------------------------------------------------------
  // (e) Async ACK -> ACCEPTED persisted -> operations polling -> APPLIED
  // -------------------------------------------------------------------------
  await check('(e) an async ack is accepted, polled and then applied', async () => {
    const root = freshOutbox('ack')
    const mock = await createMockServer()
    mock.state.mode = 'ok-async'
    mock.state.nextOperationId = 'op-backend-ack'
    let status = 'running'
    mock.state.onOperations = ({ res }) => {
      if (mock.state.polls >= 2) status = 'completed'
      respondJson(res, 200, { operations: [{ id: 'op-backend-ack', type: 'retain', status }] })
    }
    try {
      const sessionId = 'ack-session'
      const documentIds = documentIdsFor(sessionId, 1)
      enqueueOperation({
        bankId: BANK,
        cwd: workDir,
        apiUrl: mock.url,
        sessionId,
        sourceEventRange: [1, 2],
        payload: payloadFor(documentIds),
        documentIds,
        root,
      })
      const bankDir = bankDirOf(root)
      const file = operationFiles(bankDir)[0]
      // The real enqueue path persists the capture watermark right after the
      // operation file; mirror it here so "ACCEPTED is not APPLIED" is observable.
      watermarkStore.advanceCaptureWatermark(bankDir, sessionId, { watermark: 2 })
      const dispatcher = createRetainDispatcher({
        root,
        resolveAuth: () => ({ apiUrl: mock.url }),
        // A wide poll interval keeps the ACCEPTED window observable; the state is
        // persisted before the first poll, which is the contract under test.
        pollIntervalMs: 150,
        backoffBaseMs: 10,
        pollTimeoutMs: 1000,
      })
      await dispatcher.start()
      assert.equal(await dispatcher.flush({ timeoutMs: 4000 }), true)
      assert.equal(readOperationAt(bankDir, file).state, 'ACCEPTED', 'the async ack is persisted as ACCEPTED')
      const accepted = readOperationAt(bankDir, file)
      assert.equal(accepted.backendOperationId, 'op-backend-ack')
      assert.ok(accepted.nextPollAt, 'a poll deadline is scheduled')
      assert.equal(readSessionWatermark(bankDir, sessionId).appliedWatermark, 0, 'ACCEPTED is not APPLIED')

      await waitFor(() => readOperationList(bankDir).every((operation) => operation.state === 'APPLIED'), {
        label: 'polling reaches APPLIED',
        attempts: 400,
        delay: 15,
      })
      assert.ok(mock.state.polls >= 2, 'the operations endpoint was polled until terminal')
      const applied = readOperationAt(bankDir, file)
      assert.equal(applied.appliedSource, 'poll')
      assert.equal(readSessionWatermark(bankDir, sessionId).appliedWatermark, 2)
      dispatcher.stop()
    } finally {
      await mock.close()
    }
  })

  // -------------------------------------------------------------------------
  // (f) Capture watermark survives a restart; applied only after APPLIED
  // -------------------------------------------------------------------------
  await check('(f) a restart does not re-enqueue an already captured range', async () => {
    const root = freshOutbox('watermark')
    const sessionId = 'watermark-session'
    writeConfig({ apiUrl: `http://127.0.0.1:${await reserveDeadPort()}` })
    process.env.HINDSIGHT_TUNER_OUTBOX_DIR = root
    const run = startChild({ TEST_SESSION_ID: sessionId, TEST_TURNS: '1', TEST_HOLD: '1', HINDSIGHT_TUNER_OUTBOX_DIR: root })
    await run.waitForLine('RESULT')
    run.kill('SIGKILL')
    await run.waitExit()

    const bankDir = bankDirOf(root)
    const captured = readSessionWatermark(bankDir, sessionId)
    assert.equal(captured.captureWatermark, 2, 'capture watermark is persisted with the enqueue')
    assert.equal(captured.appliedWatermark, 0, 'applied watermark waits for APPLIED')
    assert.equal(operationFiles(bankDir).length, 1)

    // A brand-new process re-reads the same session snapshot. The restored
    // capture watermark makes the hook a no-op instead of a second operation.
    const lane = createMemoryLane({
      allowMemoryRetain: true,
      retainOutbox: true,
      sourceKind: 'plugin:hindsight',
      observationScopes: 'per_source',
    })
    const agent = {
      session: {
        header: { id: sessionId, cwd: workDir, origin: 'main' },
        snapshotEvents: () => sessionEventsFor(1),
      },
    }
    const replayed = lane.retainSessionTurns(agent, { shouldRetain: () => true })
    assert.deepEqual(replayed, { queued: 0, reason: 'up-to-date' }, 'the restored watermark suppresses the replay')
    assert.equal(operationFiles(bankDir).length, 1, 'no second operation was written')
    assert.equal(readSessionWatermark(bankDir, sessionId).captureWatermark, 2, 'capture watermark is unchanged')

    const mock = await createMockServer()
    try {
      writeConfig({ apiUrl: mock.url })
      const file = operationFiles(bankDir)[0]
      await new Promise((done) => setTimeout(done, 40))
      const dispatcher = createRetainDispatcher({
        root,
        resolveAuth: () => ({ apiUrl: mock.url }),
        staleDispatchMs: 5,
        backoffBaseMs: 5,
        pollIntervalMs: 5,
      })
      await dispatcher.start()
      assert.equal(await dispatcher.flush({ timeoutMs: 8000 }), true)
      await waitFor(() => readOperationList(bankDir).every((operation) => operation.state === 'APPLIED'), {
        label: 'the recovered operation is APPLIED',
      })
      assert.equal(mock.state.posts.length, 1, 'the single durable operation was delivered once')
      assert.equal(readSessionWatermark(bankDir, sessionId).appliedWatermark, 2, 'applied watermark moved only after APPLIED')
      const afterApply = lane.retainSessionTurns(agent, { shouldRetain: () => true })
      assert.deepEqual(afterApply, { queued: 0, reason: 'up-to-date' })
      assert.equal(readOperationAt(bankDir, file).state, 'APPLIED')
      dispatcher.stop()
    } finally {
      await mock.close()
    }
    lane.stopRetention()
  })

  // -------------------------------------------------------------------------
  // (g) Unwritable outbox root -> journaled fallback to the in-memory path
  // -------------------------------------------------------------------------
  await check('(g) an unwritable outbox falls back to the legacy path without losing the turn', async () => {
    const mock = await createMockServer()
    mock.state.mode = 'ok-sync'
    try {
      writeConfig({ apiUrl: mock.url })
      const blocker = join(scratch, 'outbox-blocker')
      writeFileSync(blocker, 'a regular file where a directory is needed')
      const brokenRoot = join(blocker, 'outbox') // mkdir under a file fails (ENOTDIR)
      const previousRoot = process.env.HINDSIGHT_TUNER_OUTBOX_DIR
      process.env.HINDSIGHT_TUNER_OUTBOX_DIR = brokenRoot
      try {
        const lane = createMemoryLane({
          allowMemoryRetain: true,
          retainOutbox: true,
          sourceKind: 'plugin:hindsight',
          observationScopes: 'per_source',
        })
        const sessionId = 'fallback-session'
        const agent = {
          session: {
            header: { id: sessionId, cwd: workDir, origin: 'main' },
            snapshotEvents: () => sessionEventsFor(1),
          },
        }
        const result = lane.retainSessionTurns(agent, { shouldRetain: () => true })
        assert.equal(result.queued, 1, 'the turn still reached the legacy in-memory queue')
        await lane.flushRetains({ timeoutMs: 5000 })
        assert.equal(mock.state.posts.length, 1, 'the legacy path actually delivered the retain')
        assert.deepEqual(mock.state.posts[0].ids, documentIdsFor(sessionId, 1))
        assert.equal(existsSync(brokenRoot), false, 'no half-created outbox directory')
        const journal = readJournal()
        assert.match(journal, /"event":"retain_outbox_enqueue_failed"/, 'the write failure is journaled')
        assert.match(journal, /"event":"retain_outbox_fallback"/, 'the fallback is journaled')
        lane.stopRetention()
      } finally {
        if (previousRoot === undefined) delete process.env.HINDSIGHT_TUNER_OUTBOX_DIR
        else process.env.HINDSIGHT_TUNER_OUTBOX_DIR = previousRoot
      }
    } finally {
      await mock.close()
    }
  })

  // -------------------------------------------------------------------------
  // (h) Two processes enqueuing the same range -> exactly one operation file
  // -------------------------------------------------------------------------
  await check('(h) concurrent processes enqueueing the same range create one file', async () => {
    const root = freshOutbox('concurrent')
    writeConfig({ apiUrl: `http://127.0.0.1:${await reserveDeadPort()}` })
    const sessionId = 'concurrent-session'
    const env = {
      TEST_SESSION_ID: sessionId,
      TEST_TURNS: '1',
      TEST_HOLD: '0',
      TEST_BARRIER: '1',
      HINDSIGHT_TUNER_OUTBOX_DIR: root,
    }
    const first = startChild(env)
    const second = startChild(env)
    try {
      await Promise.all([first.waitForLine('READY'), second.waitForLine('READY')])
      first.child.stdin.write('go\n')
      second.child.stdin.write('go\n')
      const [lineA, lineB] = await Promise.all([first.waitForLine('RESULT'), second.waitForLine('RESULT')])
      const results = [JSON.parse(lineA.slice('RESULT '.length)), JSON.parse(lineB.slice('RESULT '.length))]
      const queued = results.map((entries) => entries[0].queued).sort((left, right) => left - right)
      assert.deepEqual(queued, [0, 1], 'one process enqueued, the other deduped')

      const bankDir = bankDirOf(root)
      assert.equal(operationFiles(bankDir).length, 1, 'atomic create leaves exactly one operation file')
      const operation = readOperationAt(bankDir, operationFiles(bankDir)[0])
      assert.deepEqual(operation.documentIds, documentIdsFor(sessionId, 1))
      assert.equal(readSessionWatermark(bankDir, sessionId).captureWatermark, 2)

      const [exitA, exitB] = await Promise.all([first.waitExit(5000), second.waitExit(5000)])
      assert.equal(exitA.code, 0, `first child exited cleanly (stderr: ${first.stderr.trim()})`)
      assert.equal(exitB.code, 0, `second child exited cleanly (stderr: ${second.stderr.trim()})`)
      assert.equal(retentionRoot({ HINDSIGHT_TUNER_OUTBOX_DIR: root }), root, 'the env override is the outbox root')
    } finally {
      first.kill('SIGKILL')
      second.kill('SIGKILL')
    }
  })

  console.log(`reliability: ${checks} check groups passed`)
  console.log('reliability: all checks passed')
} catch (error) {
  console.error(`reliability test FAILED: ${error?.stack ?? error}`)
  process.exitCode = 1
} finally {
  killChildren()
  try { flushJournal() } catch { /* diagnostics only */ }
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch {
    // Best effort: the assertions already ran.
  }
}

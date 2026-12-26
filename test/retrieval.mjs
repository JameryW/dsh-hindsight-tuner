#!/usr/bin/env node
/**
 * Regression suite for v0.24 "Bounded Adaptive Retrieval" (roadmap PR-08 +
 * PR-09).
 *
 * The two failures this file pins:
 *   1. Every turn-time read used to carry its own relative timeout, so page
 *      search + tree + page reads + recall fallback + daemon wake could add up
 *      to several times the configured inject budget. `createDeadline` gives the
 *      whole retrieval phase one absolute instant and clips every request
 *      against it; this suite proves a slow server cannot overrun it, that a
 *      retry cannot spend a second budget, and that a sequential second read is
 *      cut off at the same absolute instant.
 *   2. The built-in lane had one `autoInject` mode for the whole session. The
 *      layered router (opt-in) chooses pages / recall / pages-then-recall from
 *      the deterministic task classification; this suite pins the decision table
 *      and drives real adaptive/wake/legacy reads through a mock Hindsight
 *      server to prove the journal and the requests agree.
 *
 * Everything runs offline against a local `node:http` mock Hindsight server plus
 * a scratch `DSH_HOME`/`HINDSIGHT_CONFIG`. No real daemon, no network, no LLM,
 * Windows-safe (ephemeral loopback port, node:path, unref'd timers, no POSIX
 * permissions).
 *
 * Coverage:
 *   0. router decision table: task kind / firstTurn / explicit mode -> action,
 *      reason, policyVersion, budget hints, clamping, determinism
 *   1. deadline: remaining/elapsed/expired/timeoutFor, abort at the absolute
 *      instant, parent-signal propagation, dispose safety, and a child process
 *      proving the timer does not keep the process alive
 *   2. http-client: DEADLINE normalization (status 0, wording, errorCode), the
 *      legacy "timed out after Nms" wording, no retry after a deadline, retry
 *      budget clipped by the deadline, and GET singleflight isolation
 *   3. adaptive lane: debug prompt -> recall (never pages), first-turn hybrid ->
 *      pages then recall fallback, edit prompt -> pages
 *   4. bounded lane: slow server returns within the absolute budget with a
 *      `retrieval_deadline` row; a sequential second read shares the deadline; a
 *      transient retry and a daemon wake cannot extend it; legacy
 *      `unifiedDeadline: false` keeps the old per-request timeouts
 *   5. defaults/compat: `retrievalPolicy: legacy` is the default and changes
 *      nothing model-visible; env `HINDSIGHT_TUNER_RETRIEVAL_POLICY` pins
 *      adaptive; the three new config keys normalize/validate/default as
 *      documented
 *
 * Zero dependencies. Run with `node test/retrieval.mjs`.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createDeadline, DEFAULT_DEADLINE_LABEL } from '../lib/runtime/deadline.js'
import {
  HYBRID_RECALL_MIN_REMAINING_MS,
  RETRIEVAL_POLICY_VERSION,
  routeRetrieval,
} from '../lib/retrieval/router.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-retrieval-'))
const homeDir = join(scratch, 'home')
const configPath = join(scratch, 'coding-agent.json')
const workDir = join(scratch, 'workspace')
const BANK = 'retrieval-bank'

mkdirSync(workDir, { recursive: true })

const ENV_KEYS = [
  'DSH_HOME',
  'HOME',
  'USERPROFILE',
  'HINDSIGHT_CONFIG',
  'HINDSIGHT_API_URL',
  'HINDSIGHT_API_TOKEN',
  'HINDSIGHT_API_PORT',
  'HINDSIGHT_BANK_ID',
  'HINDSIGHT_AUTO_INJECT',
  'HINDSIGHT_DISABLED',
  'HINDSIGHT_RETAIN_SESSIONS',
  'HINDSIGHT_DISABLE_HOOKS',
  'HINDSIGHT_SERVER_MODE',
  'HINDSIGHT_INJECT_TIMEOUT_MS',
  'HINDSIGHT_RECALL_TIMEOUT_MS',
  'HINDSIGHT_RECALL_TOOL_TIMEOUT_MS',
  'HINDSIGHT_REFLECT_TIMEOUT_MS',
  'HINDSIGHT_NO_DAEMON_SPAWN',
  'HINDSIGHT_TUNER_VIEW_POLICY',
  'HINDSIGHT_TUNER_BUDGET_POLICY',
  'HINDSIGHT_TUNER_MAX_INJECT_TOKENS',
  'HINDSIGHT_TUNER_TOKEN_MODE',
  'HINDSIGHT_TUNER_REPEAT_POLICY',
  'HINDSIGHT_TUNER_VERIFY_REMINDER',
  'HINDSIGHT_TUNER_MEMORY_LANE',
  'HINDSIGHT_TUNER_BUDGET_TIERS',
  'HINDSIGHT_TUNER_RETRIEVAL_POLICY',
  'HINDSIGHT_TUNER_UNIFIED_DEADLINE',
  'HINDSIGHT_TUNER_DECISION_TRACE',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_WEB_URL',
]
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

// Isolate the environment BEFORE importing any plugin module, so the journal and
// every scratch path land inside this test's temp directory. `HINDSIGHT_NO_
// DAEMON_SPAWN` keeps the wake path from ever launching a real `hindsight-embed`.
process.env.DSH_HOME = homeDir
process.env.HINDSIGHT_CONFIG = configPath
for (const key of ENV_KEYS) {
  if (key === 'DSH_HOME' || key === 'HINDSIGHT_CONFIG') continue
  delete process.env[key]
}
process.env.HINDSIGHT_NO_DAEMON_SPAWN = '1'

const { createMemoryLane, retrievalPolicyFor, unifiedDeadlineFor } = await import('../lib/memory-lane.js')
const { invalidatePagesCache, requestHindsight } = await import('../lib/http-client.js')
const { normalizeConfig } = await import('../index.js')
const { flushJournal } = await import('../lib/log.js')
const { validateConfig, validateSettings } = await import('../lib/validate.js')

// ---------------------------------------------------------------------------
// Check harness (same shape as test/reliability.mjs)
// ---------------------------------------------------------------------------

let checks = 0

async function check(name, body) {
  try {
    await body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    cleanup()
    throw error
  }
}

/**
 * Deterministic teardown. Defined as a hoisted function so a failed check can
 * tear the mock server down before the rejection propagates (a still-listening
 * server would otherwise keep the process alive and turn a clear failure into a
 * hang). Safe to call twice.
 */
function cleanup() {
  for (const timer of pendingTimers) clearTimeout(timer)
  pendingTimers.clear()
  for (const socket of sockets) {
    try { socket.destroy() } catch { /* best effort */ }
  }
  sockets.clear()
  try { server.close() } catch { /* already closed */ }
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Resolve true when `signal` aborts, false when the timeout wins. */
function waitForAbort(signal, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true)
      return
    }
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    signal.addEventListener('abort', () => finish(true), { once: true })
  })
}

/** Run a tiny ESM program in a child process and prove it exits on its own. */
function runNodeChild(script, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`child did not exit within ${timeoutMs}ms; an un-unref'd deadline timer keeps the process alive. stdout: ${stdout.trim()} stderr: ${stderr.trim()}`))
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

// ---------------------------------------------------------------------------
// Mock Hindsight server
// ---------------------------------------------------------------------------

const requests = []
const sockets = new Set()
const pendingTimers = new Set()
let activeHandler = null

function bankPath(suffix) {
  return `/v1/default/banks/${BANK}${suffix}`
}

function sendJson(response, status, payload) {
  if (response.writableEnded || response.destroyed) return
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(payload))
}

/** Respond after `ms`, tracked so the process can be cleaned up deterministically. */
function later(ms, fn) {
  const timer = setTimeout(() => {
    pendingTimers.delete(timer)
    try {
      fn()
    } catch {
      // A response for a test that already finished; ignore.
    }
  }, ms)
  pendingTimers.add(timer)
  return timer
}

const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  const chunks = []
  request.on('data', (chunk) => chunks.push(chunk))
  request.on('end', () => {
    let body = null
    const text = Buffer.concat(chunks).toString('utf8')
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
    }
    const entry = { method: request.method, path: url.pathname, query: url.search, body }
    requests.push(entry)
    const send = (status, payload) => sendJson(response, status, payload)
    try {
      if (typeof activeHandler === 'function') activeHandler(entry, send)
      else send(404, { detail: 'Not Found' })
    } catch (error) {
      send(500, { detail: String(error?.message ?? error) })
    }
  })
})
server.on('connection', (socket) => {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port: mockPort } = server.address()
const baseUrl = `http://127.0.0.1:${mockPort}`

function setHandler(handler) {
  activeHandler = handler
  requests.length = 0
}

function requestPaths() {
  return requests.map((entry) => `${entry.method} ${entry.path}`)
}

function countRequests(method, suffix) {
  return requests.filter((entry) => entry.method === method && entry.path.endsWith(suffix)).length
}

// ---------------------------------------------------------------------------
// Config / lane helpers
// ---------------------------------------------------------------------------

const FACT_RESULTS = [
  { id: 'm1', text: 'Pitfall: a per-request timeout does not bound the whole read.', type: 'fact' },
  { id: 'm2', text: 'The lane must share one absolute deadline per turn.', type: 'observation' },
]

function writeConfig(overrides = {}) {
  writeFileSync(configPath, JSON.stringify({
    serverMode: 'self-hosted',
    apiUrl: baseUrl,
    bankId: BANK,
    dynamicBankId: false,
    autoInject: 'pages',
    injectTimeoutMs: 7000,
    pageSearchLimit: 5,
    manageBankConfig: false,
    autoSeed: false,
    autoReflect: false,
    retainSessions: false,
    ...overrides,
  }, null, 2))
}

function settingsFor(overrides = {}, env = {}) {
  return normalizeConfig(overrides, env)
}

const legacySettings = () => settingsFor({}, {})
const adaptiveSettings = () => settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'adaptive' })

function journalEntries() {
  flushJournal()
  try {
    const text = readFileSync(join(homeDir, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl'), 'utf8')
    return text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

/** Journal rows emitted by this check (snapshot by length, because the file is append-only). */
async function withJournal(body) {
  const before = journalEntries().length
  const result = await body()
  return { result, rows: journalEntries().slice(before) }
}

function eventRow(rows, name) {
  return rows.find((row) => row.event === name) ?? null
}

function recallHandler({ recallResults = FACT_RESULTS, recallDelay = 0 } = {}) {
  return (entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      if (recallDelay > 0) {
        later(recallDelay, () => send(200, { results: recallResults }))
        return
      }
      send(200, { results: recallResults })
      return
    }
    send(404, { detail: 'Not Found' })
  }
}

function runLane(settings, { promptText, firstTurn = false, cwd = workDir } = {}) {
  const lane = createMemoryLane(settings)
  return lane.fetchTurnRecall({ cwd, promptText, firstTurn })
}

// ---------------------------------------------------------------------------
// 0. Router decision table (pure)
// ---------------------------------------------------------------------------

await check('router table: task kind, first turn, and explicit modes choose the documented action', () => {
  const base = { mode: 'pages', firstTurn: false, pageLimit: 7, recallMaxTokens: 1500, deadlineMs: 5000 }
  const expected = [
    { prompt: 'Debug the crash in lib/http-client.js', action: 'recall', reason: 'debug/failure prompt: recall atomic facts first', view: 'utility-ranked' },
    { prompt: 'Implement the retry policy in lib/http-client.js', action: 'pages', reason: 'edit task: structured pages first', view: 'truncate' },
    { prompt: 'Review the deadline handling in the lane', action: 'pages', reason: 'review task: structured pages first', view: 'truncate' },
    { prompt: 'Why does the recall fallback time out?', action: 'pages', reason: 'question task: structured pages first', view: 'truncate' },
    { prompt: 'hello there', action: 'pages', reason: 'no task signal: structured pages first', view: 'truncate' },
  ]
  for (const row of expected) {
    const decision = routeRetrieval({ ...base, promptText: row.prompt })
    assert.equal(decision.action, row.action, `${row.prompt} -> ${row.action}`)
    assert.equal(decision.reason, row.reason)
    assert.equal(decision.viewPolicy, row.view)
    assert.equal(decision.budgetTokens, 1500)
    assert.equal(decision.deadlineMs, 5000)
    assert.equal(decision.pageLimit, 7)
    assert.equal(decision.recallTopK, 6, '1500 tokens / 250 per hit')
    assert.equal(decision.allowReflectionTool, false)
    assert.equal(decision.policyVersion, RETRIEVAL_POLICY_VERSION)
    assert.deepEqual(routeRetrieval({ ...base, promptText: row.prompt }), decision, 'deterministic')
  }

  const firstTurnDebug = routeRetrieval({ ...base, promptText: 'Debug the crash', firstTurn: true })
  assert.equal(firstTurnDebug.action, 'hybrid', 'first turn outranks the task kind')
  assert.equal(
    firstTurnDebug.reason,
    `first turn: pages first, recall fallback when pages is empty and at least ${HYBRID_RECALL_MIN_REMAINING_MS}ms remain`,
  )
  assert.equal(routeRetrieval({ ...base, promptText: 'hello', firstTurn: undefined, turn: 0 }).action, 'hybrid', 'turn 0 counts as the first turn when no explicit flag is given')
  assert.equal(routeRetrieval({ ...base, promptText: 'hello', turn: 3 }).action, 'pages', 'a later turn is not first')

  const none = routeRetrieval({ ...base, promptText: 'Debug the crash', mode: 'none' })
  assert.equal(none.action, 'none', 'an explicit opt-out is never overridden')
  assert.equal(none.budgetTokens, 0)
  assert.equal(none.deadlineMs, 0)
  assert.equal(none.pageLimit, 0)
  assert.equal(none.recallTopK, 0)
  assert.match(none.reason, /explicit opt-out/)

  const reflect = routeRetrieval({ ...base, promptText: 'Debug the crash', mode: 'reflect' })
  assert.equal(reflect.action, 'recall', 'reflect is represented as recall evidence')
  assert.equal(reflect.budgetTokens, 0, 'the router does not budget a reflection it does not own')
  assert.match(reflect.reason, /never auto-reflects/)

  const clamped = routeRetrieval({ promptText: 'hello', pageLimit: 100, recallMaxTokens: 50, deadlineMs: -5 })
  assert.equal(clamped.pageLimit, 25, 'page limit clamped to 25')
  assert.equal(clamped.budgetTokens, 100, 'recall budget clamped to 100')
  assert.equal(clamped.deadlineMs, 0, 'a negative/unknown deadline is 0')
  assert.equal(routeRetrieval({ promptText: 'hello', pageLimit: 0 }).pageLimit, 5, 'invalid page limit falls back to 5')
})

// ---------------------------------------------------------------------------
// 1. Deadline unit tests
// ---------------------------------------------------------------------------

await check('deadline: absolute arithmetic, timeoutFor clamping and interval fields', () => {
  let nowMs = 10_000
  const deadline = createDeadline(500, { label: 'unit', now: () => nowMs })
  try {
    assert.equal(deadline.budgetMs, 500)
    assert.equal(deadline.label, 'unit')
    assert.equal(deadline.startedAt, 10_000)
    assert.equal(deadline.deadlineAt, 10_500)
    assert.equal(deadline.remaining(), 500)
    assert.equal(deadline.elapsed(), 0)
    assert.equal(deadline.expired(), false)
    assert.equal(deadline.timeoutFor(100), 100)
    assert.equal(deadline.timeoutFor(5000), 500)
    assert.equal(deadline.timeoutFor(), 500, 'no request ceiling means all remaining')
    assert.equal(deadline.timeoutFor(0), 0)
    assert.equal(deadline.timeoutFor(-10), 0)
    nowMs = 10_300
    assert.equal(deadline.remaining(), 200)
    assert.equal(deadline.elapsed(), 300)
    assert.equal(deadline.timeoutFor(1000), 200, 'clipped to the remaining budget')
    nowMs = 10_500
    assert.equal(deadline.remaining(), 0)
    assert.equal(deadline.expired(), true)
    assert.equal(deadline.timeoutFor(1000), 0)
    nowMs = 10_700
    assert.equal(deadline.remaining(), 0, 'never negative')
    assert.equal(deadline.elapsed(), 700)
  } finally {
    deadline.dispose()
  }
  const fallback = createDeadline(100)
  try {
    assert.equal(fallback.label, DEFAULT_DEADLINE_LABEL)
  } finally {
    fallback.dispose()
  }
})

await check('deadline: aborts at the absolute instant, never aborts from dispose, and is idempotent', async () => {
  const abandoned = createDeadline(40)
  abandoned.dispose()
  abandoned.dispose()
  assert.equal(abandoned.disposed, true)
  await sleep(90)
  assert.equal(abandoned.signal.aborted, false, 'dispose clears the timer instead of aborting')
  assert.equal(abandoned.expired(), true, 'the clock still moved past it')

  const armed = createDeadline(30)
  const aborted = await waitForAbort(armed.signal, 2000)
  assert.equal(aborted, true, 'the deadline aborts its own signal')
  assert.equal(armed.abortCause, 'deadline')
  armed.dispose()

  const zero = createDeadline(0)
  assert.equal(zero.expired(), true)
  assert.equal(zero.signal.aborted, true, 'an empty budget is already over')
  zero.dispose()
  assert.doesNotThrow(() => createDeadline(-1).dispose())
})

await check('deadline: a parent signal propagates and dispose removes the listener', async () => {
  const parent = new AbortController()
  const deadline = createDeadline(10_000, { signal: parent.signal })
  try {
    assert.equal(deadline.signal.aborted, false)
    parent.abort()
    assert.equal(await waitForAbort(deadline.signal, 1000), true)
    assert.equal(deadline.abortCause, 'parent')
  } finally {
    deadline.dispose()
  }

  const abortedParent = new AbortController()
  abortedParent.abort()
  const inherited = createDeadline(10_000, { signal: abortedParent.signal })
  try {
    assert.equal(inherited.signal.aborted, true, 'an already-aborted parent aborts immediately')
    assert.equal(inherited.abortCause, 'parent')
  } finally {
    inherited.dispose()
  }
})

await check('deadline: an armed timer does not keep the process alive (unref + child process)', async () => {
  const deadlineUrl = pathToFileURL(join(ROOT, 'lib/runtime/deadline.js')).href
  const startedAt = Date.now()
  const child = await runNodeChild(
    `import { createDeadline } from ${JSON.stringify(deadlineUrl)}\ncreateDeadline(60000)\nconsole.log('armed')`,
    6000,
  )
  assert.equal(child.code, 0, `child exited cleanly (stderr: ${child.stderr.trim()})`)
  assert.match(child.stdout, /armed/)
  assert.ok(Date.now() - startedAt < 5000, 'a live 60s deadline must not delay process exit')
})

// ---------------------------------------------------------------------------
// 2. HTTP client: deadline normalization, retry clipping, singleflight isolation
// ---------------------------------------------------------------------------

setHandler((entry, send) => {
  if (entry.path === '/timeout-only') return later(1500, () => send(200, { ok: true }))
  if (entry.path === '/deadline-abort') return later(1500, () => send(200, { ok: true }))
  if (entry.path === '/retry-then-hang') {
    const attempts = requests.filter((row) => row.path === '/retry-then-hang').length
    if (attempts === 1) return send(502, { detail: 'bad gateway' })
    return later(3000, () => send(200, { ok: true }))
  }
  if (entry.path === '/singleflight-shared') return later(150, () => send(200, { ok: true }))
  if (entry.path === '/singleflight-deadlines') return later(300, () => send(200, { ok: true }))
  send(404, { detail: 'Not Found' })
})

await check('http-client: expired deadline returns the normalized DEADLINE failure without a request', async () => {
  requests.length = 0
  const stale = createDeadline(0)
  try {
    const res = await requestHindsight({ apiUrl: baseUrl, path: '/deadline-abort', timeoutMs: 1000, deadline: stale })
    assert.equal(res.ok, false)
    assert.equal(res.status, 0)
    assert.equal(res.errorCode, 'DEADLINE')
    assert.equal(res.error, 'retrieval deadline exceeded after 0ms')
    assert.equal(requests.length, 0, 'an already-expired deadline must not open a socket')
  } finally {
    stale.dispose()
  }
})

await check('http-client: per-request timeout keeps the legacy wording (no errorCode leak)', async () => {
  requests.length = 0
  const res = await requestHindsight({ apiUrl: baseUrl, path: '/timeout-only', timeoutMs: 150 })
  assert.equal(res.ok, false)
  assert.equal(res.status, 0)
  assert.equal(res.error, 'timed out after 150ms')
  assert.equal(Object.hasOwn(res, 'errorCode'), false, 'existing callers see the byte-identical shape')
})

await check('http-client: a fired absolute deadline aborts in flight and does not retry', async () => {
  requests.length = 0
  const deadline = createDeadline(200)
  try {
    const startedAt = Date.now()
    const res = await requestHindsight({ apiUrl: baseUrl, path: '/deadline-abort', timeoutMs: 5000, deadline })
    const elapsed = Date.now() - startedAt
    assert.equal(res.errorCode, 'DEADLINE')
    assert.equal(res.error, 'retrieval deadline exceeded after 200ms')
    assert.equal(res.status, 0)
    assert.ok(elapsed <= 200 + 1200, `returned within budget + tolerance (got ${elapsed}ms)`)
    assert.equal(requests.length, 1, 'a deadline failure is final: exactly one attempt')
  } finally {
    deadline.dispose()
  }
})

await check('http-client: the transient retry budget is clipped by the absolute deadline', async () => {
  requests.length = 0
  // 1.5 s leaves ample room for the immediate 502 and the 50 ms retry delay while
  // staying far below the server's 3 s hang, so the retry always starts and the
  // second attempt is always deadline-bound. The slack matters: at 1 s a busy
  // machine could let the deadline lapse before the retry was scheduled, and the
  // check then saw one attempt instead of two.
  const deadline = createDeadline(1500)
  try {
    const startedAt = Date.now()
    const res = await requestHindsight({ apiUrl: baseUrl, path: '/retry-then-hang', timeoutMs: 5000, deadline })
    const elapsed = Date.now() - startedAt
    assert.equal(res.errorCode, 'DEADLINE')
    assert.ok(elapsed <= 1500 + 3000, `the retry could not spend a second full budget (got ${elapsed}ms)`)
    assert.equal(requests.length, 2, 'one transient retry was attempted, then the deadline stopped it')
  } finally {
    deadline.dispose()
  }
})

await check('http-client: GET singleflight is skipped for cancellable reads but kept for plain reads', async () => {
  // Plain GETs keep sharing one in-flight promise (pre-0.24 behaviour).
  requests.length = 0
  const plain = await Promise.all([
    requestHindsight({ apiUrl: baseUrl, path: '/singleflight-shared', timeoutMs: 2000 }),
    requestHindsight({ apiUrl: baseUrl, path: '/singleflight-shared', timeoutMs: 2000 }),
  ])
  assert.deepEqual(plain.map((res) => res.ok), [true, true])
  assert.equal(countRequests('GET', '/singleflight-shared'), 1, 'plain duplicates share one request')

  // Cancellable reads never share: the first caller's abort must not poison the
  // second caller's turn, and the two have different budgets.
  requests.length = 0
  const short = createDeadline(100)
  const long = createDeadline(3000)
  try {
    const [aborted, completed] = await Promise.all([
      requestHindsight({ apiUrl: baseUrl, path: '/singleflight-deadlines', timeoutMs: 5000, deadline: short, retry: false }),
      requestHindsight({ apiUrl: baseUrl, path: '/singleflight-deadlines', timeoutMs: 5000, deadline: long, retry: false }),
    ])
    assert.equal(aborted.errorCode, 'DEADLINE')
    assert.equal(completed.ok, true, 'the second caller still gets its own result')
    assert.equal(countRequests('GET', '/singleflight-deadlines'), 2, 'each budget owns its own request')
  } finally {
    short.dispose()
    long.dispose()
  }
})

// ---------------------------------------------------------------------------
// 3./4. Lane integration: adaptive routing, bounded deadline, legacy compatibility
// ---------------------------------------------------------------------------

await check('adaptive lane: a debug prompt reads recall and never pages', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    if (entry.path === bankPath('/pages/search')) return send(500, { detail: 'pages must not be read for a debug prompt' })
    send(404, { detail: 'Not Found' })
  })
  const { result: text, rows } = await withJournal(() => runLane(adaptiveSettings(), {
    promptText: 'Debug the crash in lib/http-client.js',
  }))
  assert.match(text, /## Hindsight recalled memories/)
  assert.match(text, /Pitfall: a per-request timeout does not bound the whole read\./)
  assert.equal(countRequests('GET', '/pages/search'), 0, 'adaptive recall did not touch pages')
  assert.equal(countRequests('POST', '/memories/recall'), 1)

  const policy = eventRow(rows, 'retrieval_policy')
  assert.ok(policy, 'the router decision is journaled')
  assert.equal(policy.action, 'recall')
  assert.equal(policy.reason, 'debug/failure prompt: recall atomic facts first')
  assert.equal(policy.policyVersion, RETRIEVAL_POLICY_VERSION)
  assert.equal(policy.budgetTokens, 2000)
  assert.equal(policy.deadlineMs, 7000)
  assert.equal(policy.mode, 'pages')
  assert.ok(Number.isInteger(policy.elapsed))

  const deadlineRow = eventRow(rows, 'retrieval_deadline')
  assert.ok(deadlineRow, 'the absolute deadline is journaled')
  assert.equal(deadlineRow.budget, 7000)
  assert.equal(deadlineRow.source, 'pages')
  assert.equal(deadlineRow.expired, false)
  assert.equal(typeof deadlineRow.elapsed, 'number')
})

await check('adaptive lane: first turn is hybrid, pages first and recall only when pages is empty', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'Budget rules', path: 'budget-rules', snippet: '' }] })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/p1')) {
      return send(200, { id: 'p1', name: 'Budget rules', content: '' })
    }
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      return send(200, { results: FACT_RESULTS })
    }
    send(404, { detail: 'Not Found' })
  })
  const { result: text, rows } = await withJournal(() => runLane(adaptiveSettings(), {
    promptText: 'hello there, where do I start?',
    firstTurn: true,
  }))
  assert.match(text, /## Hindsight recalled memories/, 'pages produced no text, so the recall fallback ran')
  const order = requestPaths()
  assert.equal(order[0], `GET ${bankPath('/pages/search')}`, 'pages are tried first')
  assert.ok(order.indexOf(`POST ${bankPath('/memories/recall')}`) > order.indexOf(`GET ${bankPath('/pages/search')}`))

  const policy = eventRow(rows, 'retrieval_policy')
  assert.equal(policy.action, 'hybrid')
  assert.equal(
    policy.reason,
    `first turn: pages first, recall fallback when pages is empty and at least ${HYBRID_RECALL_MIN_REMAINING_MS}ms remain`,
  )
  assert.equal(eventRow(rows, 'retrieval_deadline').budget, 7000)
})

await check('adaptive lane: an edit prompt reads pages (recall is not consulted)', async () => {
  writeConfig({ autoInject: 'recall' })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'Budget rules', path: 'budget-rules', content: 'Pages rule: cap the recall.' }] })
    }
    if (entry.path === bankPath('/memories/recall')) return send(500, { detail: 'recall must not be read for an edit prompt' })
    send(404, { detail: 'Not Found' })
  })
  const { result: text, rows } = await withJournal(() => runLane(adaptiveSettings(), {
    promptText: 'Implement the retry policy in lib/http-client.js',
  }))
  assert.match(text, /## Budget rules \(pageId: p1\)/)
  assert.match(text, /Pages rule: cap the recall\./)
  assert.equal(countRequests('POST', '/memories/recall'), 0, 'adaptive pages action replaced the legacy recall mode')
  assert.equal(eventRow(rows, 'retrieval_policy').action, 'pages')
})

await check('hierarchy lane: a missing bank degrades to no injection, not a crash', async () => {
  // A bank the daemon does not have answers 404 on every read. The plan still
  // runs and is journaled, but nothing is delivered and nothing throws.
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  setHandler((entry, send) => send(404, { detail: 'Not Found' }))
  const { result: text, rows } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.equal(text, null, 'a missing bank injects nothing')
  const policy = eventRow(rows, 'retrieval_policy')
  assert.equal(policy.action, 'hierarchy', 'the plan is journaled even when the read fails')
  assert.equal(eventRow(rows, 'builtin_inject_ok'), null, 'no injection is recorded')
})

await check('hierarchy lane: a fact question reads recall first, then pages', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'KV Cache', path: 'inference/kv', content: 'Parent page: cache lives above the chunk.' }] })
    }
    send(404, { detail: 'Not Found' })
  })
  const { result: text, rows } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.match(text, /## 未挂接证据/)
  assert.match(text, /Pitfall: a per-request timeout does not bound the whole read/)
  assert.match(text, /Parent page: cache lives above the chunk/)
  const order = requestPaths()
  const recallAt = order.findIndex((path) => path.includes('/memories/recall'))
  const pagesAt = order.findIndex((path) => path.includes('/pages/search'))
  assert.ok(recallAt >= 0 && pagesAt > recallAt, `recall must precede pages, got ${order.join(' | ')}`)
  const policy = eventRow(rows, 'retrieval_policy')
  assert.equal(policy.action, 'hierarchy')
  assert.equal(policy.grain, 'fact')
  assert.deepEqual(policy.channels, ['recall', 'pages'])
  assert.equal(policy.policyVersion, 'dsh-hindsight-tuner/hierarchy-retrieval@1')
  assert.equal(policy.attached, 0)
  assert.equal(policy.unattached, 2)
  // Read-ahead is on by default now: a fact question reads twice its recall
  // budget (capped at 4,000) so the pool has more candidates to rank.
  assert.equal(policy.recallBudget, 4000)
  const factRecall = requests.find((entry) => entry.path.includes('/memories/recall'))
  assert.equal(factRecall.body.max_tokens, 4000)
  // Opting out restores the single read.
  requests.length = 0
  const { rows: optOutRows } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy', HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD: 'false' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.equal(eventRow(optOutRows, 'retrieval_policy').recallBudget, 2000)
})

await check('hierarchy lane: score markers only ride the hierarchy view', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      return send(200, {
        results: [
          { id: 'm1', text: 'Pitfall: a per-request timeout does not bound the whole read.', type: 'fact', scores: { semantic: 0.91, final: 1.0, keyword: 0.5 } },
          { id: 'm2', text: 'The lane must share one absolute deadline per turn.', type: 'observation', scores: { semantic: 0.88, final: 0.99, keyword: 0.5 } },
        ],
      })
    }
    send(404, { detail: 'Not Found' })
  })
  const { result: hier } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.equal(hier.includes('‹s='), true, 'the hierarchy lane carries the score marker for the hierarchy view')
  const { result: budgeted } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy', HINDSIGHT_TUNER_VIEW_POLICY: 'budgeted' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.equal(budgeted.includes('‹s='), false, 'a budgeted view never receives a score marker')
})

await check('hierarchy lane: a multi-line recall fact stays on its bullet', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      return send(200, {
        results: [{
          id: 'm-multiline',
          type: 'observation',
          text: 'KV Cache 的事实第一行：迁移需要传输块表。\n第二行才是唯一的海拔细节：channel 维度是 96。',
        }],
      })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'KV Cache', path: 'inference/kv', content: 'Parent page: cache lives above the chunk.' }] })
    }
    send(404, { detail: 'Not Found' })
  })
  const { result: text } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.match(text, /KV Cache 的事实第一行/, 'the first line is delivered')
  assert.match(text, /第二行才是唯一的海拔细节：channel 维度是 96/, 'the continuation line is not dropped when pages exist')
  assert.ok(text.includes('事实第一行：迁移需要传输块表。 第二行才是唯一的海拔细节'), 'both lines stay in one recall bullet/evidence line')
})

await check('hierarchy lane: an empty page tree recalls once, not twice', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) return send(200, { results: [] })
    if (entry.method === 'GET' && entry.path === bankPath('/pages/tree')) return send(200, { pages: [], roots: [] })
    send(404, { detail: 'Not Found' })
  })
  const { result: text } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.match(text, /Pitfall: a per-request timeout does not bound the whole read/)
  assert.equal(countRequests('POST', '/memories/recall'), 1, 'the recall channel is the only recall read on an empty page tree')
  assert.equal((text.match(/Pitfall: a per-request timeout does not bound the whole read/g) ?? []).length, 1, 'the fallback fact is delivered once')
})

await check('hierarchy lane: a summary question reads pages first and still keeps leaf recall', async () => {
  writeConfig({ autoInject: 'recall' })
  invalidatePagesCache()
  requests.length = 0
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'Inference', content: '整体技术方向写在页面上。' }] })
    }
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    send(404, { detail: 'Not Found' })
  })
  const { result: text, rows } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: '概括推理优化的整体技术方向' },
  ))
  assert.match(text, /整体技术方向写在页面上/)
  assert.match(text, /## 未挂接证据/)
  assert.match(text, /The lane must share one absolute deadline per turn/)
  const order = requestPaths()
  const recallAt = order.findIndex((path) => path.includes('/memories/recall'))
  const pagesAt = order.findIndex((path) => path.includes('/pages/search'))
  assert.ok(pagesAt >= 0 && recallAt > pagesAt, `pages must precede recall, got ${order.join(' | ')}`)
  assert.equal(eventRow(rows, 'retrieval_policy').grain, 'summary')
  assert.deepEqual(eventRow(rows, 'retrieval_policy').channels, ['pages', 'recall'])
  assert.equal(eventRow(rows, 'retrieval_policy').recallBudget, 1000)
  const summaryRecall = requests.find((entry) => entry.path.includes('/memories/recall'))
  assert.equal(summaryRecall.body.max_tokens, 1000, 'summary recall is the safety net, not a second full read')
})

await check('hierarchy lane: a page hit also reads its ancestor from the page tree', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  const tree = {
    roots: [
      {
        id: 'inference',
        name: 'Inference',
        kind: 'page',
        children: [
          { id: 'kv', name: 'KV Cache', kind: 'page', is_stale: true },
          { id: 'old', name: 'Old Cache', kind: 'page', is_stale: true },
        ],
      },
    ],
  }
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'kv', name: 'KV Cache', content: '' }] })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/tree')) return send(200, tree)
    if (entry.method === 'GET' && entry.path === bankPath('/pages/kv')) {
      return send(200, { id: 'kv', name: 'KV Cache', content: '子页：迁移需要传输块表。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/inference')) {
      return send(200, { id: 'inference', name: 'Inference', content: '父页：推理页面统管缓存。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/old')) {
      return send(500, { detail: 'a stale neighbour must not be read' })
    }
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    send(404, { detail: 'Not Found' })
  })
  const { result: text, rows } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.match(text, /子页：迁移需要传输块表/)
  assert.match(text, /父页：推理页面统管缓存/)
  assert.match(text, /路径：Inference\/KV Cache/)
  assert.match(text, /过期：是/)
  assert.ok(text.indexOf('过期：是') < text.indexOf('## Inference'), 'only the stale hit is marked')
  const childAt = text.indexOf('## KV Cache')
  const parentAt = text.indexOf('## Inference')
  assert.ok(childAt >= 0 && parentAt > childAt, 'the hit stays ahead of its expanded parent')
  assert.equal(text.slice(childAt, parentAt).includes('上级：'), false, 'the parent section is already in this payload')
  assert.doesNotMatch(text.slice(parentAt >= 0 ? parentAt : 0, parentAt >= 0 ? parentAt + 180 : 0), /上级：/, 'a root page does not get a parent line')
  assert.equal(countRequests('GET', '/pages/old'), 0, 'stale neighbours are not hydrated')
  const pagesRow = rows.find((row) => row.event === 'builtin_pages_ok')
  assert.equal(pagesRow?.expanded, 1)
})

await check('hierarchy lane: an expanded page with another version is not injected', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  const tree = {
    roots: [
      {
        id: 'inference',
        name: 'Inference',
        kind: 'page',
        children: [
          {
            id: 'kv',
            name: 'KV Cache',
            kind: 'page',
            children: [
              { id: 'blocks', name: 'Blocks', kind: 'page' },
              { id: 'secret', name: 'Secret', kind: 'page' },
            ],
          },
        ],
      },
    ],
  }
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'kv', name: 'KV Cache', content: '' }] })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/tree')) return send(200, tree)
    if (entry.method === 'GET' && entry.path === bankPath('/pages/kv')) {
      return send(200, { id: 'kv', name: 'KV Cache', content: 'version: 1\nacl: team\n子页：迁移需要传输块表。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/inference')) {
      return send(200, { id: 'inference', name: 'Inference', content: 'version: 9\nacl: team\n父页不该出现。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/blocks')) {
      return send(200, { id: 'blocks', name: 'Blocks', content: 'version: 1\nacl: team\n块表属于这一版。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/secret')) {
      return send(200, { id: 'secret', name: 'Secret', content: 'version: 1\nacl: other\n别的权限不该出现。' })
    }
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: [] })
    send(404, { detail: 'Not Found' })
  })
  const { result: text, rows } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.match(text, /子页：迁移需要传输块表/)
  assert.match(text, /块表属于这一版/)
  assert.equal(text.includes('父页不该出现'), false)
  assert.equal(text.includes('别的权限不该出现'), false)
  const pagesRow = rows.find((row) => row.event === 'builtin_pages_ok')
  assert.equal(pagesRow?.expanded, 1, 'only the matching child counts as expansion')
})

await check('hierarchy lane: a page named by 关联 is read when it is in the tree', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  requests.length = 0
  const tree = {
    roots: [
      { id: 'kv', name: 'KV Cache', kind: 'page' },
      { id: 'schedule', name: 'Scheduling', kind: 'page' },
      { id: 'old', name: 'Old', kind: 'page', is_stale: true },
      { id: 'secret', name: 'Secret', kind: 'page' },
    ],
  }
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'kv', name: 'KV Cache', content: '' }] })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/tree')) return send(200, tree)
    if (entry.method === 'GET' && entry.path === bankPath('/pages/kv')) {
      return send(200, { id: 'kv', name: 'KV Cache', content: 'version: 1\n关联：Scheduling, Old, Secret\n子页：迁移需要传输块表。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/schedule')) {
      return send(200, { id: 'schedule', name: 'Scheduling', content: 'version: 1\n调度页写着块表也要传输。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/secret')) {
      return send(200, { id: 'secret', name: 'Secret', content: 'version: 9\n别的版本不该出现。' })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/old')) {
      return send(500, { detail: 'a stale related page must not be read' })
    }
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: [] })
    send(404, { detail: 'Not Found' })
  })
  const { result: text } = await withJournal(() => runLane(
    settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'KV Cache 迁移需要传输哪些数据' },
  ))
  assert.match(text, /子页：迁移需要传输块表/)
  assert.match(text, /调度页写着块表也要传输/)
  assert.equal(text.includes('别的版本不该出现'), false)
  assert.equal(countRequests('GET', '/pages/old'), 0, 'a stale related page is not read')
})

await check('bounded lane: a slow server cannot overrun the absolute inject budget', async () => {
  writeConfig({ autoInject: 'pages', injectTimeoutMs: 600 })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.path === bankPath('/pages/search')) return later(4000, () => send(200, { results: [] }))
    send(404, { detail: 'Not Found' })
  })
  const { result: outcome, rows } = await withJournal(async () => {
    const startedAt = Date.now()
    const value = await runLane(legacySettings(), { promptText: 'hello there' })
    return { value, elapsed: Date.now() - startedAt }
  })
  const elapsed = outcome.elapsed
  assert.equal(outcome.value, null, 'a timed-out search injects nothing')
  assert.ok(elapsed <= 600 + 1200, `lane returned within budget + tolerance (got ${elapsed}ms)`)
  assert.ok(elapsed < 3000, `the 4s server response was never waited for (got ${elapsed}ms)`)

  const deadlineRow = eventRow(rows, 'retrieval_deadline')
  assert.equal(deadlineRow.budget, 600)
  assert.equal(deadlineRow.source, 'pages')
  assert.equal(deadlineRow.expired, true)
  assert.ok(deadlineRow.elapsed <= 600 + 1200)
  const failure = eventRow(rows, 'builtin_failed')
  assert.ok(failure)
  assert.match(failure.error, /retrieval deadline exceeded after 600ms/)
})

await check('bounded lane: one absolute deadline is shared by sequential search + tree reads', async () => {
  writeConfig({ autoInject: 'pages', injectTimeoutMs: 600 })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.path === bankPath('/pages/search')) return later(450, () => send(200, { results: [] }))
    if (entry.path === bankPath('/pages/tree')) return later(450, () => send(200, { roots: [] }))
    send(404, { detail: 'Not Found' })
  })
  const startedAt = Date.now()
  const value = await runLane(legacySettings(), { promptText: 'hello there' })
  const elapsed = Date.now() - startedAt
  assert.equal(value, null)
  assert.equal(countRequests('GET', '/pages/search'), 1)
  assert.equal(countRequests('GET', '/pages/tree'), 1, 'the tree read was attempted, then clipped')
  // Two unclipped 450 ms reads would take >= 900 ms; the shared deadline cuts the
  // second read at the 600 ms absolute instant.
  assert.ok(elapsed <= 600 + 350, `sequential reads share one deadline (got ${elapsed}ms)`)
  assert.ok(elapsed < 900, `the second read did not get its own full timeout (got ${elapsed}ms)`)
})

await check('bounded lane: a transient retry cannot extend the deadline', async () => {
  writeConfig({ autoInject: 'pages', injectTimeoutMs: 700 })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.path !== bankPath('/pages/search')) return send(404, { detail: 'Not Found' })
    const attempts = countRequests('GET', '/pages/search')
    if (attempts === 1) return send(502, { detail: 'bad gateway' })
    return later(4000, () => send(200, { results: [] }))
  })
  const startedAt = Date.now()
  const value = await runLane(legacySettings(), { promptText: 'hello there' })
  const elapsed = Date.now() - startedAt
  assert.equal(value, null)
  assert.equal(countRequests('GET', '/pages/search'), 2, 'one transient retry happened, then the deadline stopped it')
  assert.ok(elapsed <= 700 + 1200, `the retry stayed inside the budget (got ${elapsed}ms)`)
  assert.ok(elapsed < 3000)
})

await check('bounded lane: a daemon wake is skipped once the deadline is spent', async () => {
  writeConfig({ serverMode: 'daemon', apiPort: mockPort, autoInject: 'pages', injectTimeoutMs: 700 })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.path === bankPath('/pages/search')) return later(4000, () => send(200, { results: [] }))
    if (entry.path === '/health') return later(4000, () => send(200, { status: 'ok' }))
    send(404, { detail: 'Not Found' })
  })
  const startedAt = Date.now()
  const value = await runLane(legacySettings(), { promptText: 'hello there' })
  const elapsed = Date.now() - startedAt
  assert.equal(value, null)
  assert.equal(countRequests('GET', '/health'), 0, 'no wake probe was spent after the deadline')
  assert.ok(elapsed <= 700 + 1200, `the wake path did not extend the budget (got ${elapsed}ms)`)
})

await check('legacy lane: unifiedDeadline: false keeps the old per-request timeouts and journals nothing new', async () => {
  writeConfig({ autoInject: 'pages', injectTimeoutMs: 500, unifiedDeadline: false })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.path === bankPath('/pages/search')) return later(3000, () => send(200, { results: [] }))
    send(404, { detail: 'Not Found' })
  })
  const { result: outcome, rows } = await withJournal(async () => {
    const startedAt = Date.now()
    const value = await runLane(legacySettings(), { promptText: 'hello there' })
    return { value, elapsed: Date.now() - startedAt }
  })
  assert.equal(outcome.value, null)
  assert.equal(eventRow(rows, 'retrieval_deadline'), null, 'no absolute deadline exists when unified deadlines are off')
  const failure = eventRow(rows, 'builtin_failed')
  assert.match(failure.error, /timed out after 500ms/, 'the per-request timeout wording is preserved')
  assert.ok(outcome.elapsed <= 500 + 1200)
})

await check('the explicit opt-out wins over every retrieval policy', async () => {
  // `autoInject: none` is the kill switch, and the eval's no-memory baseline
  // depends on it. A retrieval policy that reads both altitudes must not
  // resurrect injection, and it must not spend a bank request either.
  for (const policy of ['legacy', 'adaptive', 'hierarchy']) {
    writeConfig({ autoInject: 'none' })
    invalidatePagesCache()
    requests.length = 0
    setHandler((entry, send) => {
      send(500, { detail: `the opt-out must not reach the bank (${entry.path})` })
    })
    const { result } = await withJournal(() => runLane(
      settingsFor({}, policy === 'legacy' ? {} : { HINDSIGHT_TUNER_RETRIEVAL_POLICY: policy }),
      { promptText: 'KV Cache 迁移需要传输哪些数据' },
    ))
    assert.equal(result, null, `${policy}: the opt-out injects nothing`)
    assert.equal(requests.length, 0, `${policy}: the opt-out makes no bank request`)
  }
})

await check('legacy lane: the default policy is legacy and keeps the single autoInject mode', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'Budget rules', path: 'budget-rules', content: 'Pages rule: cap the recall.' }] })
    }
    if (entry.path === bankPath('/memories/recall')) return send(500, { detail: 'legacy pages mode must not recall' })
    send(404, { detail: 'Not Found' })
  })
  const settings = legacySettings()
  assert.equal(settings.retrievalPolicy, 'legacy', 'adaptive retrieval is opt-in')
  const { result: text, rows } = await withJournal(() => runLane(settings, {
    promptText: 'Debug the crash in lib/http-client.js',
  }))
  assert.match(text, /## Budget rules \(pageId: p1\)/, 'legacy pages mode is unchanged even for a debug prompt')
  assert.equal(eventRow(rows, 'retrieval_policy'), null, 'no router decision is journaled in legacy mode')
  assert.ok(eventRow(rows, 'retrieval_deadline'), 'the unified deadline still bounds the legacy mode')
  assert.equal(countRequests('POST', '/memories/recall'), 0)
})

await check('env override pins the adaptive policy end-to-end', async () => {
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  setHandler(recallHandler())
  process.env.HINDSIGHT_TUNER_RETRIEVAL_POLICY = 'adaptive'
  try {
    const settings = normalizeConfig({})
    assert.equal(settings.retrievalPolicy, 'adaptive', 'HINDSIGHT_TUNER_RETRIEVAL_POLICY overrides the bundle default')
    const { result: text, rows } = await withJournal(() => runLane(settings, {
      promptText: 'Debug the crash in lib/http-client.js',
    }))
    assert.match(text, /## Hindsight recalled memories/)
    assert.equal(eventRow(rows, 'retrieval_policy').action, 'recall')
    assert.equal(countRequests('GET', '/pages/search'), 0)
  } finally {
    delete process.env.HINDSIGHT_TUNER_RETRIEVAL_POLICY
  }
})

// ---------------------------------------------------------------------------
// 5. Config surface
// ---------------------------------------------------------------------------

await check('config: v0.24 keys have the documented defaults, env overrides and validation', () => {
  const base = normalizeConfig({}, {})
  assert.equal(base.retrievalPolicy, 'legacy')
  assert.equal(base.unifiedDeadline, true)
  assert.equal(base.decisionTrace, true)

  const env = normalizeConfig({}, {
    HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'adaptive',
    HINDSIGHT_TUNER_UNIFIED_DEADLINE: '0',
    HINDSIGHT_TUNER_DECISION_TRACE: 'false',
  })
  assert.equal(env.retrievalPolicy, 'adaptive')
  assert.equal(env.unifiedDeadline, false)
  assert.equal(env.decisionTrace, false)

  // A typo is reported rather than silently normalized, and apply() resets it.
  const invalid = normalizeConfig({}, {
    HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'sometimes',
    HINDSIGHT_TUNER_UNIFIED_DEADLINE: 'maybe',
    HINDSIGHT_TUNER_DECISION_TRACE: 'perhaps',
  })
  const issues = validateSettings(invalid).issues.map((issue) => issue.field)
  for (const field of ['retrievalPolicy', 'unifiedDeadline', 'decisionTrace']) {
    assert.ok(issues.includes(field), `${field} is validated`)
  }

  // The shared-config validator accepts the same keys.
  assert.deepEqual(validateConfig({ retrievalPolicy: 'adaptive', unifiedDeadline: false, decisionTrace: false }), [])
  assert.equal(validateConfig({ retrievalPolicy: 'nonsense' }).length, 1)
  assert.equal(validateConfig({ unifiedDeadline: 'yes' }).length, 1)

  // Layer precedence helpers: shared profile wins, bundle/env is the fallback.
  assert.equal(retrievalPolicyFor({}, {}), 'legacy')
  assert.equal(retrievalPolicyFor({ retrievalPolicy: 'adaptive' }, { retrievalPolicy: 'legacy' }), 'adaptive')
  assert.equal(retrievalPolicyFor({ retrievalPolicy: 'broken' }, { retrievalPolicy: 'adaptive' }), 'adaptive')
  assert.equal(unifiedDeadlineFor({}, {}), true)
  assert.equal(unifiedDeadlineFor({}, { unifiedDeadline: false }), false)
  assert.equal(unifiedDeadlineFor({ unifiedDeadline: false }, { unifiedDeadline: true }), false)
})

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

await check('the page payload ceiling is shared, not duplicated', async () => {
  // The lane and the read-only preview must compose with the same bound. It used
  // to be an inline expression in the lane and a literal in the preview.
  const { pagePayloadCeiling } = await import('../lib/memory-lane.js')
  assert.equal(pagePayloadCeiling(2000), 64_000, 'the shipped recall ceiling maps to 64k characters')
  assert.equal(pagePayloadCeiling(500), 40_000, 'a small budget keeps the 40k floor')
  assert.equal(pagePayloadCeiling(10_000), 200_000, 'a large budget stops at the 200k cap')
  assert.equal(pagePayloadCeiling(undefined), 64_000, 'a missing budget falls back to 2000 tokens')
  assert.equal(pagePayloadCeiling(-5), 64_000, 'a nonsense budget falls back too')
})

await check('preview-hierarchy: the tree equals what the same turn would inject', async () => {
  // The point of the preview is that it is the lane, not a copy of it. This runs
  // a real lane turn with the same settings and compiles the payload itself; the
  // two trees must be byte-identical.
  const { buildPreview } = await import('../lib/retrieval/preview.js')
  const { hierarchyView, classifyQueryGrain } = await import('../lib/retrieval/hierarchy.js')
  const { estimateTokens } = await import('../lib/tokens.js')
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  const handler = (entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'KV Cache', path: 'inference/kv', content: 'Pitfall: a per-request timeout does not bound the whole read.' }] })
    }
    send(404, { detail: 'Not Found' })
  }
  const settings = settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  // The fixture's text is English, so the question has to share words with it or
  // the compiler declines and there is no tree to compare.
  const query = 'which per-request timeout bound the whole read'

  setHandler(handler)
  const preview = await buildPreview({ query, cwd: scratch, settings })

  setHandler(handler)
  const laneText = await runLane(settings, { promptText: query, cwd: scratch })
  const { splitGlobalPreferenceBlock } = await import('../lib/envelope.js')
  const split = splitGlobalPreferenceBlock(laneText)
  const memoryText = split ? split.tail.replace(/^\n+/, '') : laneText
  const preferenceTokens = split ? estimateTokens(`${split.prefix}${split.body}`) : 0
  const expected = hierarchyView({
    text: memoryText,
    contextText: query,
    grain: classifyQueryGrain(query),
    budget: preview.budget - preferenceTokens,
    count: estimateTokens,
    evidenceFloorPct: settings.hierarchyEvidenceFloorPct,
    evidenceRank: settings.hierarchyEvidenceRank,
    evidenceNegation: settings.hierarchyEvidenceNegation === true,
    structureDetail: settings.hierarchyStructureDetail === 'full' ? 'full' : 'slim',
    slimSummaryTokens: settings.hierarchySummaryTokens,
  })
  assert.ok(expected, 'the lane copy compiles')
  assert.ok(preview.view, 'the preview compiles')
  assert.equal(preview.view.text, expected.text, 'the preview tree is the turn\'s tree')
  assert.equal(preview.view.tokens, expected.tokens, 'and it costs the same tokens')
})

await check('preview-hierarchy: a pinned policy is reported as no plan, not a hierarchy plan', async () => {
  const { buildPreview, formatPreview } = await import('../lib/retrieval/preview.js')
  writeConfig({ autoInject: 'pages', retrievalPolicy: 'legacy' })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'KV Cache', content: 'The whole read is bounded.' }] })
    }
    send(404, { detail: 'Not Found' })
  })
  const settings = settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  const preview = await buildPreview({ query: 'bounded read', cwd: scratch, settings })
  assert.equal(preview.policy, 'legacy', 'the profile wins')
  assert.deepEqual(preview.channels, [], 'no hierarchy channels are reported')
  assert.equal(preview.recallBudget, 0)
  const rendered = formatPreview({ ...preview, policyForced: false })
  assert.match(rendered, /plan {6}none: the lane read per "legacy"/)
})

await check('preview-hierarchy: the shared builder reads the lane and leaves no journal row', async () => {
  writeConfig({ autoInject: 'pages', pageSearchLimit: 7, recallOptions: { max_tokens: 777 } })
  invalidatePagesCache()
  requests.length = 0
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'KV Cache', path: 'inference/kv', content: 'Parent page: cache lives above the chunk.' }] })
    }
    send(404, { detail: 'Not Found' })
  })
  const { buildPreview, formatPreview } = await import('../lib/retrieval/preview.js')
  const settings = settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  const { result: preview, rows } = await withJournal(() => buildPreview({
    query: 'KV Cache 迁移需要传输哪些数据',
    cwd: scratch,
    settings,
  }))
  assert.equal(rows.length, 0, 'a preview writes no journal row')
  assert.equal(preview.payload, true, 'the lane produced a payload')
  assert.equal(preview.grain, 'fact')
  assert.deepEqual(preview.channels, ['recall', 'pages'])
  // Read-ahead is on by default, so the fact read doubles the profile ceiling
  // (777) instead of falling back to the bundle default (2000).
  assert.equal(preview.recallBudget, 1554, 'the profile recall ceiling is doubled by read-ahead')
  const { result: pinned } = await withJournal(() => buildPreview({
    query: 'KV Cache 迁移需要传输哪些数据',
    cwd: scratch,
    settings: settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy', HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD: 'false' }),
  }))
  assert.equal(pinned.recallBudget, 777, 'opting out reports the plain profile ceiling')
  assert.ok(preview.pages >= 1, 'the page section is counted')
  assert.equal(preview.unattached, 1, 'the facts are unattached, so the section is reported')
  assert.ok(preview.bullets >= 1, 'the facts are counted as bullets')
  assert.ok(preview.view, 'the payload compiles into a view')
  assert.ok(preview.view.tokens <= preview.budget, 'the view respects the ceiling')
  assert.match(preview.view.text, /主题：/)
  const rendered = formatPreview({ ...preview, policyForced: true })
  assert.match(rendered, /policy {4}hierarchy \(forced for this preview\)/)
  assert.match(rendered, /view {6}\d+ of \d+ memory tokens/)
})

await check('the hierarchy evidence floor ships at the measured 15% knee', async () => {
  // Measured on the live bank: 15% multiplies delivered evidence 2.4-3.3x at the
  // normal/deep ceilings while paths and summaries lose under 10%. The hierarchy
  // view is opt-in, so this default only shapes turns that asked for the tree.
  const { normalizeConfig } = await import('../index.js')
  const { validateSettings: validateHierarchy } = await import('../lib/validate.js')
  assert.equal(normalizeConfig({}, {}).hierarchyEvidenceFloorPct, 15, 'shipped default')
  // The hierarchy branch reads two pages by default: five cost 26% more payload
  // for no extra delivered evidence on the live bank.
  assert.equal(normalizeConfig({}, {}).hierarchyPageLimit, 2, 'hierarchy page limit default')
  assert.equal(normalizeConfig({}, {}).hierarchyStructureDetail, 'slim', 'slim structure default')
  assert.equal(normalizeConfig({}, {}).hierarchySummaryTokens, 40, 'summary token cap default')
  assert.equal(normalizeConfig({}, { HINDSIGHT_TUNER_HIERARCHY_SUMMARY_TOKENS: '25' }).hierarchySummaryTokens, 25, 'env override')
  assert.equal(normalizeConfig({ hierarchySummaryTokens: 15 }, {}).hierarchySummaryTokens, 15, 'row override')
  assert.ok(validateHierarchy({ hierarchySummaryTokens: 9 }).issues.some((issue) => issue.field === 'hierarchySummaryTokens'))
  assert.ok(validateHierarchy({ hierarchySummaryTokens: 81 }).issues.some((issue) => issue.field === 'hierarchySummaryTokens'))
  assert.equal(normalizeConfig({}, {}).hierarchyReadAhead, true, 'read-ahead default')
  assert.equal(normalizeConfig({}, {}).hierarchyEvidenceNegation, true, 'negation-aware admission default')
  assert.equal(normalizeConfig({}, { HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD: 'false' }).hierarchyReadAhead, false, 'env can pin read-ahead off')
  assert.equal(normalizeConfig({}, { HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_NEGATION: 'false' }).hierarchyEvidenceNegation, false, 'env can pin negation off')
  assert.equal(normalizeConfig({}, { HINDSIGHT_TUNER_HIERARCHY_STRUCTURE_DETAIL: 'full' }).hierarchyStructureDetail, 'full', 'env override')
  assert.equal(normalizeConfig({ hierarchyStructureDetail: 'FULL' }, {}).hierarchyStructureDetail, 'full', 'row override is normalised')
  assert.ok(validateHierarchy({ hierarchyStructureDetail: 'verbose' }).issues.some((issue) => issue.field === 'hierarchyStructureDetail'))
  assert.equal(normalizeConfig({}, { HINDSIGHT_TUNER_HIERARCHY_PAGE_LIMIT: '3' }).hierarchyPageLimit, 3, 'env override')
  assert.equal(normalizeConfig({ hierarchyPageLimit: 1 }, {}).hierarchyPageLimit, 1, 'row override')
  assert.ok(validateHierarchy({ hierarchyPageLimit: 0 }).issues.some((issue) => issue.field === 'hierarchyPageLimit'))
  assert.ok(validateHierarchy({ hierarchyPageLimit: 11 }).issues.some((issue) => issue.field === 'hierarchyPageLimit'))
  assert.equal(normalizeConfig({}, { HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_FLOOR_PCT: '0' }).hierarchyEvidenceFloorPct, 0, 'env can pin it off')
  assert.equal(normalizeConfig({ hierarchyEvidenceFloorPct: 30 }, {}).hierarchyEvidenceFloorPct, 30, 'a row value wins')
  const { validateSettings } = await import('../lib/validate.js')
  assert.ok(validateSettings({ hierarchyEvidenceFloorPct: 61 }).issues.some((issue) => issue.field === 'hierarchyEvidenceFloorPct'))
  assert.ok(validateSettings({ hierarchyEvidenceFloorPct: -1 }).issues.some((issue) => issue.field === 'hierarchyEvidenceFloorPct'))
  assert.equal(validateSettings({ hierarchyEvidenceFloorPct: 15 }).issues.some((issue) => issue.field === 'hierarchyEvidenceFloorPct'), false)
})

await check('preview-hierarchy: arguments and rendering are pinned', async () => {
  const {
    parseArgs,
    parseProfileTunerConfigText,
    previewSettings,
    resolvePreviewProfilePath,
  } = await import('../scripts/preview-hierarchy.mjs')
  const { formatPreview, resolveBudget, PREVIEW_VERSION } = await import('../lib/retrieval/preview.js')
  const { planHierarchyRetrieval } = await import('../lib/retrieval/hierarchy.js')
  assert.equal(PREVIEW_VERSION, 'dsh-hindsight-tuner/hierarchy-preview@1')

  assert.equal(parseArgs(['--query', 'q']).budget, null, 'no default: the ceiling comes from the profile')
  assert.equal(parseArgs(['--query', 'q', '--budget', '800']).budget, 800)
  assert.equal(parseArgs(['--query=q', '--json']).json, true, 'equals form')
  assert.equal(parseArgs(['--query=q', '--cwd=/tmp']).cwd, '/tmp')
  assert.equal(parseArgs(['--query', 'q', '--profile-config', '/tmp/p.yml']).profileConfig, '/tmp/p.yml')
  assert.equal(parseArgs([]).query, '')
  assert.equal(parseArgs(['-h']).help, true)
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/, 'unknown flag')
  assert.throws(() => parseArgs(['--query']), /requires a value/, 'missing value')
  assert.throws(() => parseArgs(['--query', 'q', '--budget', '0']), /positive number/, 'bad budget')
  // The grain is classified from the question, so a flag cannot disagree with
  // the payload the lane actually read.
  assert.throws(() => parseArgs(['--query', 'q', '--grain', 'relation']), /unknown argument/)

  const profilePatch = [
    '- id: other-plugin',
    '  config:',
    '    maxInjectTokens: 9999',
    '- id: hindsight-tuner',
    '  config:',
    '    maxInjectTokens: 2400',
    '    budgetPolicy: adaptive',
    '    budgetTiers:',
    '      light: 800',
    '      normal: 1400',
    '      deep: 2400',
    '    viewPolicy: hierarchy',
    '    verifyReminder: true',
    '  disabled: false',
    '- id: next-plugin',
    '  config: 123',
  ].join('\n')
  const row = parseProfileTunerConfigText(profilePatch)
  assert.equal(row.maxInjectTokens, 2400, 'the hindsight-tuner row wins over unrelated rows')
  assert.equal(row.budgetTiers.deep, 2400)
  assert.equal(row.disabled, undefined, 'row control keys stay out of the plugin config')
  assert.equal(parseProfileTunerConfigText('- id: other\n  config:\n    maxInjectTokens: 1'), null)
  assert.equal(parseProfileTunerConfigText('not: [valid'), null, 'unparseable YAML falls back to defaults')
  const fromRow = previewSettings({ profileConfig: row, env: {} })
  assert.equal(fromRow.maxInjectTokens, 2400, 'preview uses the profile row budget')
  assert.equal(fromRow.retrievalPolicy, 'hierarchy', 'preview still forces the hierarchy policy')
  assert.equal(fromRow.viewPolicy, 'hierarchy')
  assert.equal(
    previewSettings({ profileConfig: { ...row, viewPolicy: 'budgeted' }, env: {} }).viewPolicy,
    'budgeted',
    'other profile knobs are respected',
  )
  assert.equal(
    resolvePreviewProfilePath({ DSH_PROFILE_DIR: join(scratch, 'profile') }),
    join(scratch, 'profile', 'cordis.patch.yml'),
  )
  assert.equal(
    resolvePreviewProfilePath({ DSH_HOME: scratch, DSH_PROFILE: 'desktop' }),
    join(scratch, 'profiles', 'desktop', 'cordis.patch.yml'),
  )

  // The preview must show the ceiling a first turn gets, not a constant.
  assert.deepEqual(
    resolveBudget({ maxInjectTokens: 3000, budgetPolicy: 'off' }, null),
    { budget: 3000, source: 'maxInjectTokens, schema default or env' },
    'the source says where a candidate ceiling came from',
  )
  assert.deepEqual(
    resolveBudget({ maxInjectTokens: 4000, budgetPolicy: 'adaptive', budgetTiers: { deep: 2400 } }, null),
    { budget: 2400, source: 'deep tier' },
    'the deep tier caps the first turn',
  )
  assert.deepEqual(
    resolveBudget({ maxInjectTokens: 1800, budgetPolicy: 'adaptive', budgetTiers: { deep: 2400 } }, null),
    { budget: 1800, source: 'deep tier' },
    'the cap still wins over a larger tier',
  )
  assert.deepEqual(
    resolveBudget({}, null),
    { budget: 2400, source: 'maxInjectTokens, schema default or env' },
    'a missing cap falls back to 2400',
  )
  assert.deepEqual(resolveBudget({ maxInjectTokens: 3000 }, 800), { budget: 800, source: '--budget' }, 'the flag wins')
  assert.deepEqual(planHierarchyRetrieval({ grain: 'relation' }).channels, ['pages', 'recall'], 'an explicit grain still drives the plan')

  const base = {
    policy: 'hierarchy',
    policyForced: true,
    grain: 'fact',
    channels: ['recall', 'pages'],
    recallBudget: 2000,
    pages: 2,
    bullets: 3,
    evidenceLines: 4,
    unattached: 1,
    deduped: 0,
    budget: 800,
    payload: true,
    hasMemory: true,
    view: null,
  }
  const declined = formatPreview(base)
  assert.match(declined, /policy {4}hierarchy \(forced for this preview\)/)
  assert.match(declined, /grain fact · channels recall then pages · leaf recall 2000 tokens/)
  assert.match(declined, /2 page section\(s\) · 3 recall bullet\(s\) · 4 evidence candidate\(s\) · 1 section\(s\) of unattached evidence/)
  assert.match(declined, /declined/, 'a declined compile says so instead of printing nothing')

  // A payload with the global-preference envelope: its lines are not recall
  // bullets, and a fused payload has no leftover bullets at all.
  const { countPayload } = await import('../lib/retrieval/preview.js')
  const { GLOBAL_PREF_OPEN, GLOBAL_PREF_CLOSE } = await import('../lib/envelope.js')
  const counts = countPayload([
    GLOBAL_PREF_OPEN,
    '- [world] 用户偏好：仅本地。',
    '- [observation] 回答用中文。',
    GLOBAL_PREF_CLOSE,
    '',
    '## Hindsight recalled memories',
    '- [fact] 门禁只按冻结集判定。',
    '## Key Decisions (pageId: p1)',
    '证据：门禁只按冻结集判定。',
  ].join('\n'))
  assert.equal(counts.preferences, 2, 'preference lines are counted apart')
  assert.equal(counts.bullets, 1, 'a project recall bullet is one bullet')
  assert.equal(counts.pages, 1)
  assert.equal(counts.evidenceLines, 1)

  const rendered = formatPreview({
    ...base,
    preferences: 2,
    preferencesTokens: 240,
    preferencesText: '## 全局偏好（跨项目）[global-pref]\n- [world] 仅本地。',
    view: {
      text: '主题：P\n  证据：一条事实',
      tokens: 120,
      kept: 2,
      blocks: 9,
      hits: 1,
      evidence: { kept: 1, rescued: 0, dropped: 2 },
      reasons: { seed: 2 },
    },
  })
  assert.match(rendered, /prefs {5}reserved 240 token\(s\) before the tree/, 'the reserved block is named')
  assert.ok(rendered.indexOf('## 全局偏好') < rendered.indexOf('主题：P'), 'the block comes before the tree')
  assert.match(rendered, /compiler {2}hierarchy \(a turn compiles this only when viewPolicy resolves to hierarchy/, 'the compiler is named with its condition')
  assert.match(rendered, /120 of 560 memory tokens · kept 2 of 9 sections · hits 1 · evidence 1 \(2 did not fit\)/)
  assert.match(rendered, /主题：P/)

  // No payload at all is not the same as a declined compile: the lane can return
  // nothing because injection is off, the lane is disabled, or the bank is empty.
  const onlyPrefs = formatPreview({ ...base, hasMemory: false, preferencesTokens: 120 })
  assert.match(onlyPrefs, /read {6}only the preference block/)
  assert.equal(onlyPrefs.includes('declined'), false, 'a missing project block is not a decline')

  const empty = formatPreview({ ...base, payload: false })
  assert.match(empty, /read {6}nothing: the lane returned no payload/)
  assert.equal(empty.includes('declined'), false, 'an empty read is not called a decline')

  // A pinned shared profile wins over the bundle row, so the preview has to say
  // so instead of calling a legacy payload a hierarchy preview.
  const pinned = formatPreview({ ...base, policy: 'legacy', policyForced: false, channels: [], recallBudget: 0 })
  assert.match(pinned, /policy {4}legacy \(the shared profile pins it, so this is what a turn injects today\)/)
  assert.match(pinned, /plan {6}none: the lane read per "legacy", so the hierarchy plan did not run/)
})

await check('a muted journal records nothing', async () => {
  // The preview promises to leave no trace; the lane journals every read, so the
  // writer itself has to stop. This checks the switch, not the preview's wiring.
  const { mkdtempSync, readFileSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'journal-mute-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const { record, setJournalMuted, flushJournal } = await import('../lib/log.js')
    setJournalMuted(true)
    record({ event: 'muted_probe' })
    flushJournal()
    const path = join(dir, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')
    assert.equal(existsSync(path), false, 'a muted write creates no file')
    setJournalMuted(false)
    record({ event: 'audible_probe' })
    flushJournal()
    assert.ok(existsSync(path), 'an unmuted write creates the file')
    assert.match(readFileSync(path, 'utf8'), /audible_probe/)
    assert.equal(readFileSync(path, 'utf8').includes('muted_probe'), false, 'the muted row never landed')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

await check('preview-hierarchy: a public API URL is refused before any read', async () => {
  const { spawnSync } = await import('node:child_process')
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'preview-guard-'))
  const configPath = join(dir, 'coding-agent.json')
  writeFileSync(configPath, JSON.stringify({
    serverMode: 'self-hosted',
    apiUrl: 'https://api.hindsight.vectorize.io',
    bankId: 'guard-bank',
    dynamicBankId: false,
    autoInject: 'pages',
  }))
  const run = spawnSync(process.execPath, ['scripts/preview-hierarchy.mjs', '--query', '测试'], {
    cwd: ROOT,
    env: { ...process.env, DSH_HOME: dir, HINDSIGHT_CONFIG: configPath },
    encoding: 'utf8',
  })
  assert.equal(run.status, 2, `a non-loopback API URL exits 2 (got ${run.status})`)
  assert.match(run.stderr, /refusing a non-loopback API URL/, 'the refusal names the reason')
  assert.match(run.stderr, /api\.hindsight\.vectorize\.io/, 'and the URL it refused')
})

await check('eval wrapper: the governor sees the task prompt, not only the memory', async () => {
  // The wrapper used to hand the governor a message list containing only the
  // memory block. The governor scores that block against this turn's text, so
  // every arm was compiled against an empty question and the view could even
  // decline for lack of signal. This drives the real lane + governor through the
  // wrapper and asserts the prompt selects the matching fact.
  const { governedMemory } = await import('../eval/agents/memory-lane.mjs')
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      return send(200, {
        results: [
          { id: 'm1', text: 'The alpha deploy note says the queue drains first.', type: 'fact' },
          { id: 'm2', text: 'The beta deploy note says the index rebuild comes last.', type: 'fact' },
        ],
      })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [] })
    }
    send(404, { detail: 'Not Found' })
  })
  const settings = settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  const governed = await governedMemory({ prompt: 'What does the beta deploy note say?', cwd: scratch, settings })
  assert.ok(governed.text, 'the wrapper produced a governed block')
  assert.match(governed.text, /beta/, 'the prompt-selected fact survives')
})

await check('eval needle set: arguments, profiles and hidden checks are generated', async () => {
  const { parseArgs, profileFor } = await import('../eval/make-needle-set.mjs')
  assert.equal(parseArgs(['--out', '/tmp/x']).out, '/tmp/x')
  assert.equal(parseArgs(['--out=/tmp/x', '--count', '4']).count, 4)
  assert.throws(() => parseArgs(['--out', '/tmp/x', '--count', '0']), /1\.\.20/)
  assert.throws(() => parseArgs(['--out', '/tmp/x', '--bogus']), /unknown argument/)
  const first = profileFor(0)
  const second = profileFor(1)
  assert.notDeepEqual(first, second, 'profiles drift so one constant is not memorisable')
  assert.ok(first.timeoutMs > 1000 && first.retries >= 1)

  const { mkdtempSync, readFileSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const out = mkdtempSync(join(tmpdir(), 'needle-set-'))
  const run = spawnSync(process.execPath, ['eval/make-needle-set.mjs', '--out', out, '--count', '1'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const tasks = JSON.parse(readFileSync(join(out, 'tasks.json'), 'utf8'))
  assert.equal(tasks.tasks.length, 1)
  const task = tasks.tasks[0]
  assert.equal(task.category, 'needle')
  assert.ok(task.check.args[0] && existsSync(task.check.args[0]), 'the checker lives outside the repository')
  assert.equal(existsSync(join(out, task.id, 'memories.json')), false, 'the profile is not in the checkout')
  assert.equal(existsSync(join(out, 'memories', `${task.id}.json`)), true, 'the profile is a memory document outside the checkout')
  assert.equal(existsSync(join(out, task.id, '.git')), true, 'the fixture is a git checkout so arms get worktrees')
  const memories = JSON.parse(readFileSync(join(out, 'memories', `${task.id}.json`), 'utf8'))
  // The bulk-page variant makes the page bigger than one turn's budget so the
  // compiler has to choose; its docs still carry no deployment values.
  const bulkOut = mkdtempSync(join(tmpdir(), 'needle-bulk-'))
  const bulkRun = spawnSync(process.execPath, ['eval/make-needle-set.mjs', '--out', bulkOut, '--count', '1', '--bulk-docs', '3'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(bulkRun.status, 0, bulkRun.stderr)
  const bulkTask = JSON.parse(readFileSync(join(bulkOut, 'tasks.json'), 'utf8')).tasks[0]
  assert.equal(existsSync(join(bulkOut, bulkTask.id, 'docs', 'ops-0.md')), true, 'bulk docs exist')
  assert.equal(existsSync(join(bulkOut, bulkTask.id, 'memories.json')), false, 'bulk repo still has no profile file')
  const bulkPage = JSON.parse(readFileSync(join(bulkOut, 'pages', `${bulkTask.id}.json`), 'utf8'))
  assert.match(bulkPage.source_query, /long operations guide/, 'the page is asked to cover every section')
  assert.equal(memories.filter((entry) => entry.role === 'needle').length, 1)
  assert.ok(memories.filter((entry) => entry.role === 'distractor').length >= 2, 'distractor profiles exist')
  // The checker must fail on the untouched repo and pass once the values are applied.
  const before = spawnSync(process.execPath, [task.check.args[0]], { cwd: join(out, task.id), encoding: 'utf8' })
  assert.equal(before.status, 1, 'the default config does not pass')
  const checkerSource = readFileSync(task.check.args[0], 'utf8')
  const needleValues = memories.find((entry) => entry.role === 'needle').content
  const needleEndpoint = /endpoint=([^\s;]+)/.exec(needleValues)[1].replace(/\.+$/, '')
  assert.equal(checkerSource.includes(needleEndpoint), false, 'the checker stores a hash, not the values')
  const source = readFileSync(join(out, task.id, 'src', 'config.js'), 'utf8')
  const needle = memories.find((entry) => entry.role === 'needle').content
  const timeout = Number(/timeoutMs=(\d+)/.exec(needle)[1])
  const retries = Number(/retries=(\d+)/.exec(needle)[1])
  const endpoint = /endpoint=([^\s;]+)/.exec(needle)[1].replace(/\.+$/, '')
  writeFileSync(join(out, task.id, 'src', 'config.js'), source
    .replace('timeoutMs: 1000', `timeoutMs: ${timeout}`)
    .replace('retries: 1', `retries: ${retries}`)
    .replace('https://default.example/v0', endpoint))
  const after = spawnSync(process.execPath, [task.check.args[0]], { cwd: join(out, task.id), encoding: 'utf8' })
  assert.equal(after.status, 0, after.stderr)
})

await check('eval memory-lane wrapper: stdin, loopback guard and prompt assembly', async () => {
  const { readStdin, governedMemory } = await import('../eval/agents/memory-lane.mjs')
  const { PassThrough } = await import('node:stream')
  const stream = new PassThrough()
  const reading = readStdin(stream)
  stream.end('task prompt text')
  assert.equal(await reading, 'task prompt text', 'the prompt is read from stdin')

  // A non-loopback profile is refused before any read, like the rest of the plugin.
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'wrapper-guard-'))
  const configPath = join(dir, 'coding-agent.json')
  writeFileSync(configPath, JSON.stringify({ serverMode: 'self-hosted', apiUrl: 'https://api.hindsight.vectorize.io', bankId: 'x', dynamicBankId: false }))
  const previous = process.env.HINDSIGHT_CONFIG
  process.env.HINDSIGHT_CONFIG = configPath
  try {
    await assert.rejects(
      () => governedMemory({ prompt: 'q', cwd: scratch }),
      /refuses a non-loopback API URL/,
      'the wrapper refuses a public API URL',
    )
  } finally {
    if (previous === undefined) delete process.env.HINDSIGHT_CONFIG
    else process.env.HINDSIGHT_CONFIG = previous
  }
})

await check('eval seed-fixtures: arguments and file collection are bounded', async () => {
  const { parseArgs, collectFixtureFiles } = await import('../eval/seed-fixtures.mjs')
  assert.equal(parseArgs(['--fixtures', '/tmp/x']).fixtures, '/tmp/x')
  assert.equal(parseArgs(['--fixtures=/tmp/x', '--dry-run']).dryRun, true)
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/)
  assert.throws(() => parseArgs(['--fixtures']), /requires a directory/)
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'seed-collect-'))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'node_modules'))
  writeFileSync(join(root, 'README.md'), '# fixture')
  writeFileSync(join(root, 'src', 'index.js'), 'export const x = 1')
  writeFileSync(join(root, 'node_modules', 'skip.js'), 'ignored')
  writeFileSync(join(root, 'binary.bin'), Buffer.from([0, 1, 2]))
  const files = collectFixtureFiles(root)
  assert.deepEqual(files.map((file) => file.relative).sort(), ['README.md', 'src/index.js'], 'only allowed files outside skipped dirs')
  assert.ok(files.every((file) => !file.path.includes('node_modules')))
})

await check('the /hindsight preview command runs through the plugin surface', async () => {
  // The command is user-facing and was only covered through buildPreview. This
  // assembles the plugin with a fake host and invokes the registered handler.
  const { apply } = await import('../index.js')
  writeConfig({ autoInject: 'pages' })
  invalidatePagesCache()
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) return send(200, { results: FACT_RESULTS })
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'KV Cache', path: 'inference/kv', content: 'Pitfall: a per-request timeout does not bound the whole read.' }] })
    }
    send(404, { detail: 'Not Found' })
  })
  let command = null
  const disposers = []
  const ctx = {
    on() {
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    inject(_deps, callback) {
      callback({
        tools: { register() {} },
        commands: { register(descriptor) { command = descriptor } },
        agents: {},
        webServer: null,
        connection: null,
      })
      return () => {}
    },
  }
  try {
    apply(ctx, { memoryLane: 'builtin', autoTune: false, retrievalPolicy: 'hierarchy', viewPolicy: 'hierarchy', maxInjectTokens: 2400, autoInject: 'pages' })
    assert.ok(command, 'the hindsight command is registered')
    const invocation = { rawInput: 'preview which per-request timeout bound the whole read', agent: { session: { header: { cwd: scratch, id: 'cmd-preview' } } } }
    const result = await command.handler(invocation)
    assert.equal(result.kind, 'success', 'the preview command succeeds')
    assert.match(result.text, /policy {4}hierarchy \(forced for this preview\)/)
    assert.match(result.text, /compiler {2}hierarchy/)
    const missing = await command.handler({ rawInput: 'preview', agent: { session: { header: { cwd: scratch, id: 'cmd-preview' } } } })
    assert.equal(missing.kind, 'error', 'a missing question is an error')
    assert.match(missing.text, /provide a question/)
  } finally {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Shutdown is best effort.
      }
    }
  }
})

await check('preview-hierarchy: handles null payload, counts global preferences, forwards knobs, and sets policyForced', async () => {
  const { buildPreview } = await import('../lib/retrieval/preview.js')
  writeConfig({ autoInject: 'pages', globalBankId: 'global-pref-bank' })
  invalidatePagesCache()
  let patchCount = 0
  setHandler((entry, send) => {
    if (entry.method === 'PATCH' || entry.method === 'PUT' || entry.method === 'POST') {
      if (!entry.path.includes('/memories/recall')) patchCount += 1
    }
    send(404, { detail: 'Not Found' })
  })
  const emptyPreview = await buildPreview({
    query: 'empty bank question',
    cwd: scratch,
    settings: settingsFor({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
  })
  assert.equal(emptyPreview.payload, false)
  assert.equal(emptyPreview.hasMemory, false)
  assert.equal(emptyPreview.view, null)
  assert.equal(emptyPreview.policyForced, true)

  writeConfig({ autoInject: 'pages', globalBankId: 'global-pref-bank', retrievalPolicy: 'hierarchy' })
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path.endsWith('/global-pref-bank/memories/recall')) {
      return send(200, { results: [{ id: 'g1', text: 'Always answer concisely.', type: 'world' }] })
    }
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      return send(200, {
        results: [
          { id: 'm1', text: 'legacy profile is not the deployment profile (timeoutMs=800).', type: 'fact' },
          { id: 'm2', text: 'deployment profile is timeoutMs=4000 (retries=3, handed over in notes).', type: 'fact' },
        ],
      })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      return send(200, { results: [{ id: 'p1', name: 'Deploy', path: 'ops/deploy', content: 'deployment profile notes.' }] })
    }
    send(404, { detail: 'Not Found' })
  })
  const pinnedPreview = await buildPreview({
    query: 'which deployment profile timeoutMs',
    cwd: scratch,
    budget: 240,
    settings: settingsFor({
      hierarchyReadAhead: true,
      hierarchyEvidenceFloorPct: 40,
      hierarchyEvidenceNegation: true,
    }, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
  })
  assert.equal(pinnedPreview.policyForced, false, 'shared profile pinned hierarchy, so not forced')
  assert.equal(pinnedPreview.preferences, 1, 'global preference lines are counted')
  assert.equal(pinnedPreview.recallBudget, 4000, 'readAhead is forwarded to planHierarchyRetrieval')
  assert.ok(pinnedPreview.view)
  assert.match(pinnedPreview.view.text, /timeoutMs=4000/, 'evidenceFloorPct and evidenceNegation are forwarded')
  assert.equal(patchCount, 0, 'readOnly preview never writes to the bank')
})

await check('withJournalMuted isolates concurrent async scopes', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'journal-scope-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const { record, withJournalMuted, flushJournal } = await import('../lib/log.js')
    await Promise.all([
      withJournalMuted(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        record({ event: 'scoped_muted_probe' })
      }),
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        record({ event: 'concurrent_unmuted_probe' })
      })(),
    ])
    flushJournal()
    const content = readFileSync(join(dir, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl'), 'utf8')
    assert.equal(content.includes('scoped_muted_probe'), false, 'muted async scope leaves no row')
    assert.equal(content.includes('concurrent_unmuted_probe'), true, 'concurrent unmuted caller still writes')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

await check('eval wrapper: honors calibrated tokenBudgetMode and readOnly lane', async () => {
  const { governedMemory } = await import('../eval/agents/memory-lane.mjs')
  const { estimateCalibratedTokens } = await import('../lib/tokens.js')
  writeConfig({ autoInject: 'pages', manageBankConfig: true })
  invalidatePagesCache()
  let bankMutated = false
  setHandler((entry, send) => {
    if (entry.method === 'PATCH' || entry.method === 'PUT') bankMutated = true
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      return send(200, { results: [{ id: 'm1', text: '这是一段中文校准测试事实。', type: 'fact' }] })
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) return send(200, { results: [] })
    send(404, { detail: 'Not Found' })
  })
  const governed = await governedMemory({
    prompt: '中文校准测试事实是什么？',
    cwd: scratch,
    settings: settingsFor({ tokenBudgetMode: 'calibrated' }, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
  })
  assert.ok(governed.text)
  assert.equal(governed.tokens, estimateCalibratedTokens(governed.text), 'returns calibrated token count')
  assert.equal(bankMutated, false, 'readOnly lane never mutates bank config')
})

await check('hierarchy: second channel is skipped when first returns empty near deadline', async () => {
  writeConfig({ autoInject: 'pages', unifiedDeadline: true, injectTimeoutMs: 1000 })
  invalidatePagesCache()
  let pagesSearchHits = 0
  setHandler((entry, send) => {
    if (entry.method === 'POST' && entry.path === bankPath('/memories/recall')) {
      setTimeout(() => send(200, { results: [] }), 700)
      return
    }
    if (entry.method === 'GET' && entry.path === bankPath('/pages/search')) {
      pagesSearchHits += 1
      return send(200, { results: [] })
    }
    send(404, { detail: 'Not Found' })
  })
  const result = await runLane(
    settingsFor({ unifiedDeadline: true, injectTimeoutMs: 1000 }, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' }),
    { promptText: 'what is the timeout setting?', cwd: scratch },
  )
  assert.equal(result, null)
  assert.equal(pagesSearchHits, 0, 'second channel skipped when < 400ms remains even after empty first read')
})

cleanup()
console.log(`retrieval: ${checks} check groups passed`)
console.log('retrieval: all checks passed')

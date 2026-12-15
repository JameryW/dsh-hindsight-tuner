/**
 * Tests for the record-only observability foundation (v0.24.0 PR-10 + PR-12):
 * the in-memory MemoryView registry and the content-free MemoryDecisionTrace.
 *
 * Pure-module checks come first (schema shape, validation, determinism, bounded
 * FIFO, baseViewId linking, buffered writer/rotation/disable), then the governor
 * is driven through a fake DSH payload to prove three things that matter for a
 * record-only release:
 *   1. exactly one MemoryView + one DecisionTrace per governed turn, including
 *      the no-injection and repeat-skip turns;
 *   2. a full -> delta -> reentry chain registers the right delivery modes and
 *      baseViewId links;
 *   3. the model-visible decision text is byte-identical with tracing disabled,
 *      and the trace file never contains recall text.
 *
 * v0.31 adds the config half of trace retention: `decisionTraceSegments`
 * (default 5, 1..10) is normalized/validated/reset like every other numeric
 * setting, the governor passes it to the writer, and the generated config table
 * documents it without shipping it in the bundled row.
 *
 * Scratch DSH_HOME/trace dirs keep the live profile untouched. Zero
 * dependencies; run with `node test/observability.mjs`.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-observability-'))
const TRACE_ROOT = join(scratch, 'trace-root')
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
process.env.DSH_HOME = scratch
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
// A developer's shell kill switch (or a pinned retention bound) must not change
// the behaviour this suite pins; the env checks pass their own env object.
delete process.env.HINDSIGHT_TUNER_DECISION_TRACE
delete process.env.HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS

const {
  DEFAULT_VIEW_LIMIT,
  DELIVERY_MODES,
  FACT_ID_SOURCE_CHARS,
  MAX_OMITTED_FACT_IDS,
  MAX_SELECTED_FACT_IDS,
  MEMORY_VIEW_SCHEMA,
  createViewRegistry,
  factIdsForLines,
  provisionalFactId,
  viewContentHash,
} = await import('../lib/governor/view-registry.js')
const {
  DECISION_ACTIONS,
  DECISION_TRACE_SCHEMA,
  DECISIONS_FILE,
  DEFAULT_TRACE_MAX_SEGMENTS,
  MAX_TRACE_SEGMENTS,
  POLICY_VERSION,
  createDecisionTraceWriter,
  decisionTraceEnabled,
  joinOutcome,
  validateDecisionTrace,
  validateTraceOutcome,
} = await import('../lib/observability/trace.js')
const { estimateTokens } = await import('../lib/tokens.js')
const { flushJournal } = await import('../lib/log.js')
const { createGovernor } = await import('../lib/governor.js')
const { apply, normalizeConfig } = await import('../index.js')
const { validateConfig, validateSettings } = await import('../lib/validate.js')
const { checkConfigDocs } = await import('../scripts/check-config-docs.mjs')

process.on('exit', () => {
  try { flushJournal() } catch { /* diagnostics only */ }
  rmSync(scratch, { recursive: true, force: true })
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SESSION = 'obs-session'

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function check(name, body) {
  try {
    body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const JOURNAL_FILE = join(scratch, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')

/** Journal rows written so far (flushed first); best effort, test-only. */
function journalRows() {
  flushJournal()
  if (!existsSync(JOURNAL_FILE)) return []
  return readFileSync(JOURNAL_FILE, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function journalEvents(sessionId) {
  return journalRows().filter((entry) => entry.session === sessionId)
}

// --- MemoryView registry: schema, ids, bounded FIFO -------------------------
function viewInput(overrides = {}) {
  return {
    snapshotId: `${SESSION}:snapshot:1`,
    sessionId: SESSION,
    taskId: 'obs-task',
    policyVersion: POLICY_VERSION,
    sequence: 1,
    selectedFactIds: [provisionalFactId('- alpha fact one')],
    renderedText: '## Alpha\n- alpha fact one',
    estimatedTokens: 20,
    deliveryMode: 'full',
    ...overrides,
  }
}

check('MemoryView records follow the memory-view@1 contract', () => {
  const registry = createViewRegistry()
  const view = registry.next(viewInput())
  assert.equal(MEMORY_VIEW_SCHEMA, 'dsh-hindsight-tuner/memory-view@1')
  assert.equal(registry.schema, MEMORY_VIEW_SCHEMA)
  assert.equal(DEFAULT_VIEW_LIMIT, 200)
  assert.deepEqual(DELIVERY_MODES, ['full', 'delta', 'reentry'])
  assert.match(view.viewId, UUID_RE)
  assert.equal(view.sessionId, SESSION)
  assert.equal(view.taskId, 'obs-task')
  assert.equal(view.policyVersion, POLICY_VERSION)
  assert.equal(view.sequence, 1)
  assert.equal(view.snapshotId, `${SESSION}:snapshot:1`)
  assert.deepEqual(Object.keys(view), [
    'viewId',
    'snapshotId',
    'sessionId',
    'taskId',
    'policyVersion',
    'sequence',
    'selectedFactIds',
    'omittedFactIds',
    'invalidatedFactIds',
    'renderedText',
    'contentHash',
    'estimatedTokens',
    'deliveryMode',
    'createdAt',
  ])
  assert.equal(view.contentHash, sha256(view.renderedText))
  assert.equal(view.contentHash.length, 64)
  assert.equal(view.estimatedTokens, 20)
  assert.equal('actualTokens' in view, false)
  assert.equal('baseViewId' in view, false)
  assert.deepEqual(view.omittedFactIds, [])
  assert.deepEqual(view.invalidatedFactIds, [])
  assert.ok(Number.isFinite(Date.parse(view.createdAt)), 'createdAt is an ISO timestamp')
  assert.ok(Object.isFrozen(view))
  assert.ok(Object.isFrozen(view.selectedFactIds))
})

check('provisional fact ids are deterministic, content-addressed and bounded', () => {
  const line = '- alpha fact one is long enough to count'
  const id = provisionalFactId(line)
  assert.match(id, /^[0-9a-f]{16}$/)
  assert.equal(id, provisionalFactId(line), 'the same line hashes to the same id')
  assert.equal(provisionalFactId(''), null, 'a blank line carries no fact')
  assert.equal(provisionalFactId(undefined), null)
  assert.equal(viewContentHash('abc'), sha256('abc'), 'the view content hash is sha256(renderedText)')
  assert.ok(FACT_ID_SOURCE_CHARS >= 32 && FACT_ID_SOURCE_CHARS <= 512, 'the id source window is bounded')
  const lines = Array.from({ length: 200 }, (_, index) => `- fact ${index} is long enough to count`)
  const selected = factIdsForLines(lines)
  assert.equal(selected.length, MAX_SELECTED_FACT_IDS, 'selected ids are bounded')
  assert.equal(new Set(selected).size, selected.length, 'ids are unique')
  assert.equal(factIdsForLines([...lines, lines[0]], MAX_OMITTED_FACT_IDS).length, MAX_OMITTED_FACT_IDS, 'omitted ids are bounded')
  assert.deepEqual(factIdsForLines([line, line], 8), [id], 'a repeated line collapses to one id')
  const prefix = 'x'.repeat(FACT_ID_SOURCE_CHARS)
  assert.equal(provisionalFactId(`${prefix}a`), provisionalFactId(`${prefix}b`), 'ids hash a bounded prefix')
  assert.notEqual(provisionalFactId(prefix), provisionalFactId('a short line'))
  assert.equal(factIdsForLines([], 10).length, 0)
})

check('the registry normalizes ids and rejects invalid identity or shape', () => {
  const registry = createViewRegistry()
  const first = provisionalFactId('- first fact line long enough')
  const second = provisionalFactId('- second fact line long enough')
  const view = registry.next(viewInput({
    selectedFactIds: [first, first, second],
    actualTokens: 19,
    baseViewId: randomUUID(),
  }))
  assert.deepEqual(view.selectedFactIds, [first, second], 'duplicate ids collapse')
  assert.equal(view.actualTokens, 19)
  assert.ok('baseViewId' in view)
  assert.deepEqual(view.omittedFactIds, [], 'id arrays default to empty')

  const invalid = [
    [{}, 'missing fields'],
    [viewInput({ sessionId: '' }), 'empty session'],
    [viewInput({ snapshotId: '' }), 'empty snapshot'],
    [viewInput({ taskId: '' }), 'empty task'],
    [viewInput({ policyVersion: '' }), 'empty policy'],
    [viewInput({ deliveryMode: 'partial' }), 'unknown delivery mode'],
    [viewInput({ sequence: 0 }), 'zero sequence'],
    [viewInput({ sequence: 1.5 }), 'fractional sequence'],
    [viewInput({ renderedText: '' }), 'empty rendered text'],
    [viewInput({ renderedText: 42 }), 'non-string rendered text'],
    [viewInput({ estimatedTokens: -1 }), 'negative tokens'],
    [viewInput({ estimatedTokens: Number.NaN }), 'NaN tokens'],
    [viewInput({ actualTokens: 'many' }), 'non-numeric actual tokens'],
    [viewInput({ selectedFactIds: 'abc' }), 'non-array ids'],
    [viewInput({ selectedFactIds: ['NOT-HEX'] }), 'malformed id'],
    [viewInput({ baseViewId: 'not-a-uuid' }), 'malformed base view id'],
    [viewInput({ viewId: randomUUID() }), 'caller-assigned identity'],
    [viewInput({ contentHash: 'deadbeef' }), 'caller-assigned content hash'],
    [viewInput({ renderedText: undefined }), 'undefined rendered text'],
  ]
  for (const [input, label] of invalid) {
    assert.throws(() => registry.next(input), /memory-view/, label)
  }
  assert.throws(() => createViewRegistry({ limit: 0 }), /memory-view/, 'limit is a positive integer')
  assert.throws(() => createViewRegistry({ limit: 2.5 }), /memory-view/)
})

check('the registry is a cross-session bounded FIFO with list/latest/summary', () => {
  const registry = createViewRegistry({ limit: 3 })
  assert.equal(registry.limit, 3)
  assert.equal(registry.size, 0)
  const a1 = registry.next(viewInput({ sessionId: 'a', taskId: 'a', snapshotId: 'a:snapshot:1', sequence: 1 }))
  const a2 = registry.next(viewInput({ sessionId: 'a', taskId: 'a', snapshotId: 'a:snapshot:2', sequence: 2, baseViewId: a1.viewId }))
  const b1 = registry.next(viewInput({ sessionId: 'b', taskId: 'b', snapshotId: 'b:snapshot:1', sequence: 1 }))
  assert.equal(registry.size, 3)
  assert.equal(registry.get(a1.viewId).viewId, a1.viewId)
  assert.deepEqual(registry.list('a').map((view) => view.viewId), [a1.viewId, a2.viewId], 'list is FIFO order within a session')
  assert.equal(registry.latest('a').viewId, a2.viewId)
  assert.equal(registry.list('missing').length, 0)
  assert.equal(registry.latest('missing'), null)

  const c1 = registry.next(viewInput({ sessionId: 'c', taskId: 'c', snapshotId: 'c:snapshot:1', sequence: 1 }))
  assert.equal(registry.size, 3, 'the size bound holds across sessions')
  assert.equal(registry.get(a1.viewId), null, 'the oldest cross-session view is evicted')
  assert.deepEqual(registry.list('a').map((view) => view.viewId), [a2.viewId])
  assert.equal(registry.latest('b').viewId, b1.viewId)
  assert.equal(registry.latest('c').viewId, c1.viewId)

  const summary = registry.summary()
  assert.equal(summary.schema, MEMORY_VIEW_SCHEMA)
  assert.equal(summary.limit, 3)
  assert.equal(summary.size, 3)
  assert.equal(summary.byMode.full, 3)
  assert.deepEqual(summary.sessions.map((entry) => entry.sessionId), ['a', 'b', 'c'])
  assert.equal(summary.sessions[0].views, 1)
  assert.equal(summary.sessions[0].latestViewId, a2.viewId)
  assert.equal(summary.sessions[0].firstSequence, 2)

  registry.clear()
  assert.equal(registry.size, 0)
  assert.deepEqual(registry.list(), [])
})

check('baseViewId links a full -> delta -> reentry chain', () => {
  const registry = createViewRegistry()
  const full = registry.next(viewInput())
  assert.equal('baseViewId' in full, false, 'a full view has no base')
  const delta = registry.next(viewInput({
    deliveryMode: 'delta',
    sequence: 2,
    snapshotId: `${SESSION}:snapshot:2`,
    baseViewId: full.viewId,
  }))
  const reentry = registry.next(viewInput({
    deliveryMode: 'reentry',
    sequence: 3,
    snapshotId: `${SESSION}:snapshot:3`,
    baseViewId: delta.viewId,
  }))
  assert.equal(delta.baseViewId, full.viewId)
  assert.equal(reentry.baseViewId, delta.viewId)
  assert.equal(registry.latest(SESSION).viewId, reentry.viewId)
  assert.equal(registry.get(reentry.baseViewId).deliveryMode, 'delta')
})

// --- DecisionTrace validation ----------------------------------------------
const FEATURES = {
  turn: 1,
  firstTurn: 0,
  repetitionRatio: 0.25,
  lastCapped: 0,
  budgetTokens: 1600,
  beforeTokens: 900,
  afterTokens: 800,
  omittedBlocks: 2,
  deltaTurns: 0,
  viewTrimmed: 1,
  reentered: 0,
}

function traceInput(overrides = {}) {
  return {
    traceId: randomUUID(),
    sessionId: SESSION,
    contextFeatures: { ...FEATURES },
    availableActions: [...DECISION_ACTIONS],
    selectedAction: 'inject-view',
    propensity: 1,
    policyVersion: POLICY_VERSION,
    snapshotId: `${SESSION}:snapshot:2`,
    deliveredViewId: randomUUID(),
    retrievalLatencyMs: 12.5,
    injectedTokens: 800,
    outcome: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

check('a canonical decision trace validates against the @1 schema', () => {
  assert.equal(DECISION_TRACE_SCHEMA, 'dsh-hindsight-tuner/memory-decision-trace@1')
  assert.equal(POLICY_VERSION, 'dsh-hindsight-tuner/policy@1')
  assert.deepEqual([...DECISION_ACTIONS], ['reentry', 'inject-view', 'inject-delta', 'skip-repeat', 'inject-full', 'none'])
  const minimal = traceInput()
  assert.equal(Object.keys(minimal).length, 13, 'the minimal record carries the required fields plus outcome')
  const full = {
    ...minimal,
    projectId: 'repo-1',
    baseSha: 'a420b9d',
    totalInputTokens: 4000,
    totalOutputTokens: 500,
    cachedTokens: 1000,
  }
  assert.equal(Object.keys(full).length, 18, 'every schema field can be present at once')
  const result = validateDecisionTrace(full)
  assert.equal(result.ok, true, result.ok ? '' : result.errors.join('; '))
  assert.deepEqual(validateDecisionTrace(minimal), { ok: true, trace: minimal })
})

check('the trace rejects missing and mistyped fields', () => {
  const required = [
    'traceId',
    'sessionId',
    'contextFeatures',
    'availableActions',
    'selectedAction',
    'propensity',
    'policyVersion',
    'retrievalLatencyMs',
    'injectedTokens',
    'createdAt',
  ]
  for (const key of required) {
    const trace = traceInput()
    delete trace[key]
    const result = validateDecisionTrace(trace)
    assert.equal(result.ok, false, `${key} must be required`)
    assert.ok(result.errors.some((error) => error.includes(key)), `the error names ${key}`)
  }
  const bad = [
    { traceId: 'not-a-uuid' },
    { sessionId: '' },
    { sessionId: 42 },
    { taskId: 'unknown-field-is-rejected' },
    { contextFeatures: null },
    { contextFeatures: { turn: '1' } },
    { contextFeatures: { turn: Number.POSITIVE_INFINITY } },
    { availableActions: [] },
    { availableActions: 'inject-full' },
    { availableActions: ['inject-full', 'inject-full'] },
    { availableActions: ['inject-full'], selectedAction: 'inject-view' },
    { selectedAction: 'not-an-action' },
    { propensity: 1.5 },
    { propensity: -0.1 },
    { propensity: '1' },
    { policyVersion: '' },
    { retrievalLatencyMs: -1 },
    { retrievalLatencyMs: Number.NaN },
    { injectedTokens: 'many' },
    { totalInputTokens: -5 },
    { cachedTokens: 'cached' },
    { outcome: { success: true } },
    { createdAt: 'yesterday' },
    { createdAt: 0 },
    { snapshotId: 'nope' },
    { deliveredViewId: 'nope' },
    { baseSha: 'xyz' },
    { projectId: 7 },
  ]
  for (const overrides of bad) {
    const result = validateDecisionTrace(traceInput(overrides))
    assert.equal(result.ok, false, `should reject ${JSON.stringify(overrides)}`)
  }
})

check('the trace rejects unknown keys, smuggled text and credentials', () => {
  const unknown = validateDecisionTrace({ ...traceInput(), renderedText: 'recalled page body' })
  assert.equal(unknown.ok, false)
  assert.match(unknown.errors.join(' '), /renderedText/)
  for (const key of ['prompt', 'content', 'apiToken']) {
    assert.equal(validateDecisionTrace({ ...traceInput(), [key]: 'x' }).ok, false, `${key} must be rejected`)
  }
  for (const key of ['prompt', 'transcript', 'content', 'text', 'body', 'apiToken', 'password']) {
    assert.equal(
      validateDecisionTrace(traceInput({ contextFeatures: { ...FEATURES, [key]: 1 } })).ok,
      false,
      `contextFeatures.${key} must be rejected`,
    )
  }
  assert.equal(validateDecisionTrace(traceInput({ contextFeatures: { ...FEATURES, turn: [1] } })).ok, false, 'arrays are not features')
  const tooMany = {}
  for (let index = 0; index < 33; index += 1) tooMany[`feature${index}`] = index
  assert.equal(validateDecisionTrace(traceInput({ contextFeatures: tooMany })).ok, false, 'oversized feature maps are rejected')
  for (const overrides of [
    { sessionId: 'sk-' + 'a'.repeat(24) },
    { projectId: 'ghp_' + 'b'.repeat(24) },
    { snapshotId: 'sk-' + 'a'.repeat(24) + ':snapshot:1' },
    { sessionId: 'xoxb-0123456789' },
    { sessionId: 'bearer ' + 'a'.repeat(16) },
  ]) {
    assert.equal(validateDecisionTrace(traceInput(overrides)).ok, false, `secrets are rejected: ${JSON.stringify(overrides)}`)
  }
  assert.equal(validateDecisionTrace(traceInput({ sessionId: 'akia' + 'A'.repeat(16) })).ok, true, 'lowercase akia prefix is not rejected')
  assert.equal(validateDecisionTrace(traceInput({ sessionId: 'proj-short' })).ok, true, 'short session ids pass')
  assert.equal(
    validateDecisionTrace(traceInput({ availableActions: ['none', 'none'], selectedAction: 'none' })).ok,
    false,
    'duplicate availableActions are rejected',
  )
  const actions = Array.from({ length: 17 }, (_, index) => `action-${index}`)
  assert.equal(validateDecisionTrace(traceInput({ availableActions: actions, selectedAction: 'action-0' })).ok, false, 'action arrays are bounded')
})

check('joinOutcome returns a copy, rejects bad outcomes and stays write-invalid', () => {
  const trace = traceInput()
  const raw = JSON.stringify(trace)
  const outcome = { success: true, attempts: 2, totalCost: 0.0123, wallTimeMs: 4321.5, validatorResultId: 'validator-7' }
  assert.equal(validateTraceOutcome(outcome).ok, true)
  const joined = joinOutcome(trace, outcome)
  assert.notEqual(joined, trace)
  assert.equal(JSON.stringify(trace), raw, 'the input trace is not mutated')
  assert.deepEqual(joined.outcome, outcome)
  assert.equal(joined.traceId, trace.traceId)
  assert.equal(joined.contextFeatures.turn, trace.contextFeatures.turn)
  const persisted = validateDecisionTrace(joined)
  assert.equal(persisted.ok, false, 'a joined trace is intentionally not writable')
  assert.match(persisted.errors.join(' '), /outcome must be null/)
  assert.throws(() => joinOutcome({ ...trace, traceId: undefined }, outcome), /invalid decision trace/)
  const badOutcomes = [
    { success: 'yes', attempts: 1, totalCost: 0, wallTimeMs: 1 },
    { success: true, attempts: -1, totalCost: 0, wallTimeMs: 1 },
    { success: true, attempts: 1, totalCost: Number.NaN, wallTimeMs: 1 },
    { success: true, attempts: 1, totalCost: 0 },
    { success: true, attempts: 1, totalCost: 0, wallTimeMs: 1, transcript: 'text' },
    { success: true, attempts: 1, totalCost: 0, wallTimeMs: 1, validatorResultId: 7 },
  ]
  for (const bad of badOutcomes) {
    assert.throws(() => joinOutcome(trace, bad), /invalid trace outcome/, JSON.stringify(bad))
  }
})

// --- DecisionTrace writer: buffering, rotation, disable ---------------------
check('decisionTraceEnabled honours the env kill switch and the settings key', () => {
  delete process.env.HINDSIGHT_TUNER_DECISION_TRACE
  assert.equal(decisionTraceEnabled({}), true, 'undefined defaults to enabled')
  assert.equal(decisionTraceEnabled({ decisionTrace: true }), true)
  assert.equal(decisionTraceEnabled({ decisionTrace: false }), false)
  for (const value of ['0', 'false', 'off', 'no', 'OFF']) {
    process.env.HINDSIGHT_TUNER_DECISION_TRACE = value
    assert.equal(decisionTraceEnabled({ decisionTrace: true }), false, `env ${value} disables`)
  }
  process.env.HINDSIGHT_TUNER_DECISION_TRACE = '1'
  assert.equal(decisionTraceEnabled({}), true)
  assert.equal(decisionTraceEnabled({ decisionTrace: false }), false, 'settings disable wins over an env enable')
  delete process.env.HINDSIGHT_TUNER_DECISION_TRACE
})

check('the trace writer buffers, flushes, reads and never stores recall text', () => {
  const dir = join(scratch, 'writer-basic')
  const writer = createDecisionTraceWriter({ dir })
  assert.equal(writer.enabled, true)
  assert.equal(writer.dir, dir)
  assert.equal(writer.file, join(dir, DECISIONS_FILE))
  const first = traceInput({ sessionId: 'writer-a' })
  const second = traceInput({ sessionId: 'writer-b' })
  assert.equal(writer.record(first), true)
  assert.equal(writer.record(second), true)
  assert.equal(writer.pending, 2)
  assert.equal(existsSync(writer.file), false, 'rows are buffered off the pre-step path')
  writer.flush()
  assert.equal(writer.pending, 0)
  assert.deepEqual(writer.read({ limit: 10 }).map((row) => row.traceId), [first.traceId, second.traceId])
  assert.deepEqual(writer.read({ limit: 1 }).map((row) => row.traceId), [second.traceId])
  assert.deepEqual(writer.read().map((row) => row.sessionId), ['writer-a', 'writer-b'])
  const raw = readFileSync(writer.file, 'utf8')
  assert.match(raw, /"traceId"/)
  for (const smuggled of ['renderedText', 'prompt', 'alpha fact']) {
    assert.equal(raw.includes(smuggled), false, `the trace file never contains ${smuggled}`)
  }
  const bad = { ...traceInput(), injectedTokens: 'lots' }
  assert.equal(writer.record(bad), false, 'an invalid trace is rejected, not written')
  assert.ok(writer.lastErrors.length > 0)
  writer.flush()
  assert.equal(writer.read().length, 2, 'the rejected row never reaches disk')
  writeFileSync(writer.file, `\n${readFileSync(writer.file, 'utf8')}\n{"partial": true\n`)
  assert.deepEqual(writer.read().map((row) => row.traceId), [first.traceId, second.traceId], 'blank and torn lines are skipped safely')
  writer.close()
  assert.equal(writer.record(traceInput()), false, 'a closed writer rejects records')
  writer.close()
})

check('the writer rotates to .1 at maxBytes and read spans both segments', () => {
  const dir = join(scratch, 'writer-rotate')
  const writer = createDecisionTraceWriter({ dir, maxBytes: 64 })
  const ids = []
  for (let index = 0; index < 2; index += 1) {
    const trace = traceInput({ sessionId: `rot-${index}` })
    ids.push(trace.traceId)
    assert.equal(writer.record(trace), true)
  }
  writer.flush()
  for (let index = 2; index < 4; index += 1) {
    const trace = traceInput({ sessionId: `rot-${index}` })
    ids.push(trace.traceId)
    assert.equal(writer.record(trace), true)
  }
  writer.flush()
  assert.ok(existsSync(`${writer.file}.1`), 'the oversized segment was rotated')
  assert.deepEqual(writer.read({ limit: 10 }).map((row) => row.traceId), ids, 'read keeps oldest-first across segments')
  assert.deepEqual(writer.read({ limit: 2 }).map((row) => row.traceId), ids.slice(-2))
  writer.close()
})

/** Record `count` traces in one buffered batch and flush (one rotation per call). */
function flushBatch(writer, prefix, count = 2) {
  const ids = []
  for (let index = 0; index < count; index += 1) {
    const trace = traceInput({ sessionId: `${prefix}-${index}` })
    ids.push(trace.traceId)
    assert.equal(writer.record(trace), true)
  }
  writer.flush()
  return ids
}

check('the writer keeps maxSegments rotated segments and evicts the oldest', () => {
  const dir = join(scratch, 'writer-rotate-3')
  const writer = createDecisionTraceWriter({ dir, maxBytes: 64, maxSegments: 3 })
  assert.equal(writer.maxSegments, 3)
  // Five flushes with maxBytes 64: each flush rotates first, so the active file
  // holds the batch just written and `.1`..`.3` hold the three before it.
  const batches = []
  for (let batch = 0; batch < 5; batch += 1) batches.push(flushBatch(writer, `seg-${batch}`))
  assert.ok(existsSync(`${writer.file}.1`), '.1 exists')
  assert.ok(existsSync(`${writer.file}.2`), '.2 exists')
  assert.ok(existsSync(`${writer.file}.3`), '.3 exists')
  assert.equal(existsSync(`${writer.file}.4`), false, 'no segment beyond maxSegments')
  const retained = batches.slice(-4).flat()
  assert.deepEqual(
    writer.read({ limit: 100 }).map((row) => row.traceId),
    retained,
    'read returns oldest-first across .3/.2/.1/active with the oldest batch evicted',
  )
  // The first batch must be gone everywhere, including from the oldest segment.
  assert.equal(readFileSync(writer.file, 'utf8').includes(batches[0][0]), false)
  assert.equal(readFileSync(`${writer.file}.3`, 'utf8').includes(batches[0][0]), false, 'oldest segment was evicted, not merely shifted')
  assert.equal(readFileSync(`${writer.file}.1`, 'utf8').includes(batches[3][0]), true, '.1 holds the newest rotated batch')
  assert.equal(readFileSync(writer.file, 'utf8').includes(batches[4][0]), true, 'the active file holds the current batch')
  assert.deepEqual(writer.read({ limit: 3 }).map((row) => row.traceId), retained.slice(-3), 'limit keeps the newest rows')
  assert.deepEqual(writer.read({ limit: 0 }).map((row) => row.traceId), retained, 'an invalid limit falls back to the default')
  writer.close()
})

check('maxSegments:1 retains only the .1 segment', () => {
  const dir = join(scratch, 'writer-rotate-1')
  const writer = createDecisionTraceWriter({ dir, maxBytes: 64, maxSegments: 1 })
  assert.equal(writer.maxSegments, 1)
  const batches = []
  for (let batch = 0; batch < 3; batch += 1) batches.push(flushBatch(writer, `single-${batch}`))
  assert.ok(existsSync(`${writer.file}.1`))
  assert.equal(existsSync(`${writer.file}.2`), false, 'maxSegments 1 keeps exactly one rotated segment')
  assert.deepEqual(writer.read({ limit: 10 }).map((row) => row.traceId), [...batches[1], ...batches[2]])
  assert.equal(writer.read({ limit: 10 }).some((row) => batches[0].includes(row.traceId)), false, 'the oldest batch is evicted')
  writer.close()
})

check('maxSegments is clamped 1..10 and defaults for invalid values', () => {
  const dir = join(scratch, 'writer-segment-clamp')
  const cases = [
    [undefined, DEFAULT_TRACE_MAX_SEGMENTS],
    [{}, DEFAULT_TRACE_MAX_SEGMENTS],
    [{ maxSegments: 3 }, 3],
    [{ maxSegments: 0 }, 1],
    [{ maxSegments: -7 }, 1],
    [{ maxSegments: MAX_TRACE_SEGMENTS + 5 }, MAX_TRACE_SEGMENTS],
    [{ maxSegments: 2.5 }, DEFAULT_TRACE_MAX_SEGMENTS],
    [{ maxSegments: '3' }, DEFAULT_TRACE_MAX_SEGMENTS],
    [{ maxSegments: null }, DEFAULT_TRACE_MAX_SEGMENTS],
  ]
  cases.forEach(([option, expected], index) => {
    const writer = createDecisionTraceWriter({ dir: join(dir, `case-${index}`), ...(option ?? {}) })
    assert.equal(writer.maxSegments, expected, `maxSegments ${JSON.stringify(option)} -> ${expected}`)
    writer.close()
  })
  assert.equal(DEFAULT_TRACE_MAX_SEGMENTS, 5)
  assert.equal(MAX_TRACE_SEGMENTS, 10)
})

check('read never throws on a missing, torn or unreadable segment', () => {
  const dir = join(scratch, 'writer-read-robust')
  const writer = createDecisionTraceWriter({ dir, maxBytes: 64, maxSegments: 3 })
  const ids = flushBatch(writer, 'robust')
  // A missing segment (the default state) and an unreadable segment must both be
  // skipped rather than turn a status/outcome read into an exception.
  assert.deepEqual(writer.read({ limit: 5 }).map((row) => row.traceId), ids)
  mkdirSync(`${writer.file}.2`, { recursive: true })
  appendFileSync(`${writer.file}.1`, '{"torn":\n')
  const rows = writer.read({ limit: 5 })
  assert.deepEqual(rows.map((row) => row.traceId), ids, 'torn lines and unreadable segments are ignored')
  assert.equal(writer.record(traceInput({ sessionId: 'robust-after' })), true)
  writer.flush()
  assert.doesNotThrow(() => writer.read({ limit: 50 }))
  writer.close()
})

check('the writer honours HINDSIGHT_TUNER_TRACE_DIR and the default tuner dir', () => {
  const override = join(scratch, 'writer-env-dir')
  process.env.HINDSIGHT_TUNER_TRACE_DIR = override
  try {
    const writer = createDecisionTraceWriter()
    assert.equal(writer.dir, override)
    assert.equal(writer.file, join(override, DECISIONS_FILE))
    writer.record(traceInput())
    writer.flush()
    assert.ok(existsSync(join(override, DECISIONS_FILE)))
    writer.close()
  } finally {
    process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
  }
  delete process.env.HINDSIGHT_TUNER_TRACE_DIR
  try {
    const writer = createDecisionTraceWriter()
    assert.equal(writer.dir, join(scratch, 'storages', 'dsh-hindsight-tuner'), 'the default is tunerDir()')
    assert.equal(existsSync(writer.file), false, 'constructing the writer creates no file')
    writer.close()
  } finally {
    process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
  }
})

await checkAsync('the unref-ed flush timer writes without an explicit flush', async () => {
  const dir = join(scratch, 'writer-timer')
  const writer = createDecisionTraceWriter({ dir, flushMs: 30 })
  assert.equal(writer.record(traceInput()), true)
  assert.equal(existsSync(writer.file), false)
  await sleep(250)
  assert.ok(existsSync(writer.file), 'the timer flushed the buffer')
  assert.equal(writer.read({ limit: 5 }).length, 1)
  writer.close()
})

check('env and option disable the writer without creating a file', () => {
  const optionDir = join(scratch, 'writer-disabled-option')
  const optionWriter = createDecisionTraceWriter({ dir: optionDir, enabled: false })
  assert.equal(optionWriter.enabled, false)
  assert.equal(optionWriter.record(traceInput()), false)
  optionWriter.flush()
  optionWriter.close()
  assert.equal(existsSync(join(optionDir, DECISIONS_FILE)), false, 'a disabled writer never creates the file')

  const settingsDir = join(scratch, 'writer-disabled-settings')
  const settingsWriter = createDecisionTraceWriter({ dir: settingsDir, settings: { decisionTrace: false } })
  assert.equal(settingsWriter.enabled, false, 'settings.decisionTrace === false disables the writer')
  assert.equal(settingsWriter.record(traceInput()), false)
  settingsWriter.flush()
  settingsWriter.close()
  assert.equal(existsSync(join(settingsDir, DECISIONS_FILE)), false)

  const envDir = join(scratch, 'writer-disabled-env')
  process.env.HINDSIGHT_TUNER_DECISION_TRACE = '0'
  try {
    const envWriter = createDecisionTraceWriter({ dir: envDir })
    assert.equal(envWriter.enabled, false)
    assert.equal(envWriter.record(traceInput()), false)
    envWriter.flush()
    envWriter.close()
    assert.equal(existsSync(join(envDir, DECISIONS_FILE)), false, 'the env kill switch suppresses the file')
  } finally {
    delete process.env.HINDSIGHT_TUNER_DECISION_TRACE
  }
})

check('the writer flushes on maxPending and reports flush errors without throwing', () => {
  const dir = join(scratch, 'writer-max-pending')
  const writer = createDecisionTraceWriter({ dir, maxPending: 2 })
  assert.equal(writer.record(traceInput()), true)
  assert.equal(existsSync(writer.file), false, 'one buffered row waits for the timer')
  assert.equal(writer.record(traceInput()), true, 'the second row hits maxPending and flushes synchronously')
  assert.ok(existsSync(writer.file))
  assert.equal(writer.read({ limit: 5 }).length, 2)
  writer.close()

  // Point the writer at a regular file so mkdir/append fails cross-platform.
  const blocked = join(scratch, 'writer-blocked')
  writeFileSync(blocked, 'not a directory')
  const errors = []
  const failing = createDecisionTraceWriter({ dir: blocked, onError: (error) => errors.push(error) })
  assert.equal(failing.record(traceInput()), true)
  assert.doesNotThrow(() => failing.flush(), 'a failed flush never throws on the pre-step path')
  assert.equal(errors.length, 1, 'the flush failure is reported through onError')
  assert.ok(failing.lastError)
  failing.close()
})

// --- Governor integration: fake payload/session -----------------------------
const PROMPT = 'Fix the delta accounting bug in lib/governor.js'
const FULL_RECALL = [
  '### Alpha',
  '- alpha fact one about lib/governor.js is long enough',
  '',
  '### Beta',
  '- beta fact two about the token budget is long enough',
].join('\n')
const SUPERSET_RECALL = `${FULL_RECALL}\n\n### Gamma\n- gamma fact three is new and long enough to count`

const METER = { mode: 'fast', measure: estimateTokens, count: estimateTokens, fastCount: estimateTokens }

const BASE_SETTINGS = {
  maxInjectTokens: 4000,
  budgetPolicy: 'off',
  repeatPolicy: 'skip',
  repeatThreshold: 0.5,
  verifyReminder: false,
  viewPolicy: 'truncate',
  viewContextMessages: 0,
  sourceKind: 'plugin:hindsight',
  decisionTrace: true,
}

function makeStats() {
  return {
    sources: {},
    stackTurns: 0,
    preSteps: 0,
    prestepErrors: 0,
    totalChars: 0,
    totalTokens: 0,
    turns: 0,
    seen: 0,
    lastTurnTokens: 0,
    maxTurnTokens: 0,
    scenarios: {},
    tiers: {},
    capped: 0,
    dropped: 0,
    trimmedTokens: 0,
    viewTurns: 0,
    viewKept: 0,
    viewOmitted: 0,
    reentered: 0,
    deltas: 0,
    deltaSaved: 0,
    repeatSkips: 0,
    savedTokens: 0,
    lastRepeat: 0,
  }
}

function makeGovernor(settings = {}, options = {}) {
  const governor = createGovernor({ ...BASE_SETTINGS, ...settings }, makeStats(), METER, options)
  return { governor }
}

function humanMessage(id, text = PROMPT) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function recallMessage(id, text) {
  return { id, role: 'user', source: { kind: 'plugin:hindsight', form: 'recall' }, content: [{ type: 'text', text }] }
}

function payloadFor(sessionId) {
  return { agent: { session: { header: { id: sessionId, cwd: scratch } } } }
}

/** Recall texts delivered by one pre-step decision (turn-time injections only). */
function deliveredRecallTexts(decision) {
  if (!decision || !Array.isArray(decision.messages)) return []
  return decision.messages
    .filter((message) => message?.source?.kind === 'plugin:hindsight' && message?.source?.form === 'recall')
    .map((message) => (Array.isArray(message.content) ? message.content.find((block) => block?.type === 'text')?.text : message.content))
    .filter((text) => typeof text === 'string')
}

function flushTrace(governor) {
  const writer = governor.traceWriter()
  assert.ok(writer, 'the governor exposes its trace writer')
  writer.flush()
  return writer.read({ limit: 50 })
}

await checkAsync('a delivered turn records one MemoryView and one DecisionTrace', async () => {
  const traceDir = join(scratch, 'gov-single')
  process.env.HINDSIGHT_TUNER_TRACE_DIR = traceDir
  const sessionId = 'obs-single'
  // `decisionTrace: undefined` pins the "key absent defaults ON" behaviour.
  const { governor } = makeGovernor({ decisionTrace: undefined })
  const decision = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1'), recallMessage('r1', FULL_RECALL)] }),
  )
  const writer = governor.traceWriter()
  assert.ok(writer)
  assert.equal(writer.enabled, true)
  const rows = flushTrace(governor)
  assert.equal(rows.length, 1, 'exactly one decision trace for the governed turn')
  const row = rows[0]
  const views = governor.views()
  assert.ok(views)
  const list = views.list(sessionId)
  assert.equal(list.length, 1, 'exactly one MemoryView for the delivered turn')
  const view = list[0]
  const delivered = deliveredRecallTexts(decision)
  assert.equal(delivered.length, 1)
  assert.equal(view.renderedText, delivered[0], 'the view records the delivered text')

  // MemoryView contract
  assert.equal(view.deliveryMode, 'full')
  assert.equal(view.sequence, 1)
  assert.equal(view.snapshotId, `${sessionId}:snapshot:1`)
  assert.equal(view.sessionId, sessionId)
  assert.equal(view.taskId, sessionId, 'no task identity yet: the session is the stable key')
  assert.equal(view.policyVersion, POLICY_VERSION)
  assert.equal('baseViewId' in view, false, 'a full view has no base')
  assert.equal(view.contentHash, sha256(view.renderedText))
  assert.equal(view.estimatedTokens, estimateTokens(view.renderedText))
  assert.ok(view.selectedFactIds.length >= 2, 'selected ids are derived from delivered substantive lines')
  assert.deepEqual(view.omittedFactIds, [])
  assert.deepEqual(view.invalidatedFactIds, [])
  assert.equal(views.latest(sessionId).viewId, view.viewId)
  assert.deepEqual(views.summary().byMode, { full: 1, delta: 0, reentry: 0 })

  // DecisionTrace contract
  assert.match(row.traceId, UUID_RE)
  assert.equal(row.sessionId, sessionId)
  assert.equal(row.selectedAction, 'inject-full')
  assert.deepEqual(row.availableActions, [...DECISION_ACTIONS])
  assert.equal(row.propensity, 1, 'the deterministic policy has propensity 1')
  assert.equal(row.policyVersion, POLICY_VERSION)
  assert.equal(row.deliveredViewId, view.viewId)
  assert.equal(row.snapshotId, view.snapshotId)
  assert.equal(row.injectedTokens, view.estimatedTokens)
  assert.equal(row.retrievalLatencyMs, 0, 'no built-in fetch happened on this turn')
  assert.equal(row.outcome, null, 'outcome is unknowable at pre-step')
  assert.equal(row.createdAt, new Date(row.createdAt).toISOString())
  assert.deepEqual(Object.keys(row.contextFeatures), [
    'turn',
    'firstTurn',
    'repetitionRatio',
    'lastCapped',
    'budgetTokens',
    'beforeTokens',
    'afterTokens',
    'omittedBlocks',
    'deltaTurns',
    'viewTrimmed',
    'reentered',
  ])
  assert.equal(
    Object.values(row.contextFeatures).every((value) => typeof value === 'number' && Number.isFinite(value)),
    true,
    'contextFeatures are numbers only',
  )
  assert.equal(row.contextFeatures.turn, 0)
  assert.equal(row.contextFeatures.firstTurn, 1)
  assert.equal(row.contextFeatures.budgetTokens, 4000)
  assert.equal(row.contextFeatures.afterTokens, view.estimatedTokens)
  assert.equal(row.contextFeatures.viewTrimmed, 0)
  assert.equal(row.contextFeatures.reentered, 0)

  // Journal: new events only, after the turn's existing events.
  const events = journalEvents(sessionId)
  assert.deepEqual(events.map((entry) => entry.event), ['memory_view', 'memory_decision'])
  assert.equal(events[0].viewId, view.viewId)
  assert.equal(events[0].mode, 'full')
  assert.equal(events[0].tokens, view.estimatedTokens)
  assert.equal(events[0].sequence, 1)
  assert.equal(events[0].hash, view.contentHash.slice(0, 12))
  assert.equal(events[1].traceId, row.traceId)
  assert.equal(events[1].action, 'inject-full')
  assert.equal(events[1].propensity, 1)
  assert.equal(events[1].viewId, view.viewId)
  assert.equal(readFileSync(writer.file, 'utf8').includes('alpha fact one'), false, 'the trace file stays content-free')
  governor.dispose()
  process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
})

/** Drive full -> superset (delta) -> compaction re-entry on one governor. */
async function runThreeTurns(governor, sessionId) {
  const d1 = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1'), recallMessage('r1', FULL_RECALL)] }),
  )
  const d2 = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h2'), recallMessage('r2', SUPERSET_RECALL)] }),
  )
  const fullDelivered = deliveredRecallTexts(d1)[0]
  const deltaDelivered = deliveredRecallTexts(d2)[0]
  assert.ok(fullDelivered, 'the first turn delivered the full recall')
  assert.ok(deltaDelivered, 'the second turn delivered a delta')
  assert.match(deltaDelivered, /new-facts delta/, 'the fixture exercises the delta path')
  const events = [
    { type: 'user/message', seq: 1, data: { source: { kind: 'plugin:hindsight' }, content: [{ type: 'text', text: fullDelivered }] } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'plugin:hindsight' }, content: [{ type: 'text', text: deltaDelivered }] } },
    // A later compaction shadows both injected messages.
    { type: 'user/message', seq: 9, data: { shadowedSeqs: [1, 2] }, content: [{ type: 'text', text: 'context compacted' }] },
  ]
  const d3 = await governor.onPreStep(
    { agent: { session: { header: { id: sessionId, cwd: scratch }, events } } },
    async () => ({ kind: 'enter', messages: [humanMessage('h3')] }),
  )
  const reentryDelivered = deliveredRecallTexts(d3)
  assert.equal(reentryDelivered.length, 1, 'the re-entry path injected one recall')
  assert.match(reentryDelivered[0], /memory re-injected after context compaction/)
  return [deliveredRecallTexts(d1), deliveredRecallTexts(d2), reentryDelivered]
}

await checkAsync('tracing is record-only: the decision text is byte-identical when disabled', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-identity-enabled')
  const enabled = makeGovernor()
  const enabledSession = 'obs-identity-on'
  const enabledTexts = await runThreeTurns(enabled.governor, enabledSession)
  const rows = flushTrace(enabled.governor)
  const views = enabled.governor.views()
  assert.ok(views)
  const viewList = views.list(enabledSession)

  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-identity-disabled')
  const disabled = makeGovernor({ decisionTrace: false })
  const disabledSession = 'obs-identity-off'
  const disabledTexts = await runThreeTurns(disabled.governor, disabledSession)
  assert.equal(disabled.governor.views(), null, 'disabling removes the registry')
  assert.equal(disabled.governor.traceWriter(), null, 'disabling removes the writer')
  assert.deepEqual(enabledTexts, disabledTexts, 'the model-visible decision text is byte-identical with tracing off')
  assert.equal(existsSync(join(scratch, 'gov-identity-disabled', DECISIONS_FILE)), false, 'a disabled governor writes no trace file')

  // full -> delta -> reentry chain, ids and actions
  assert.deepEqual(rows.map((row) => row.selectedAction), ['inject-full', 'inject-delta', 'reentry'])
  assert.deepEqual(viewList.map((view) => view.deliveryMode), ['full', 'delta', 'reentry'])
  assert.deepEqual(viewList.map((view) => view.sequence), [1, 2, 3])
  assert.deepEqual(
    viewList.map((view) => view.snapshotId),
    [1, 2, 3].map((number) => `${enabledSession}:snapshot:${number}`),
  )
  assert.equal('baseViewId' in viewList[0], false)
  assert.equal(viewList[1].baseViewId, viewList[0].viewId, 'delta links to the full view it applies over')
  assert.equal(viewList[2].baseViewId, viewList[1].viewId, 're-entry links to the view it rebuilds from')
  assert.ok(viewList[1].selectedFactIds.length >= 1, 'the delta view records the new block')
  assert.ok(viewList[1].omittedFactIds.length >= 1, 'the delta view records the repeated blocks it omitted')
  assert.deepEqual(viewList[2].omittedFactIds, [])
  assert.deepEqual(rows.map((row) => row.deliveredViewId), viewList.map((view) => view.viewId))
  assert.equal(rows[1].contextFeatures.deltaTurns, 1)
  assert.equal(rows[1].contextFeatures.repetitionRatio > 0, true)
  assert.equal(rows[2].contextFeatures.reentered, 1)
  assert.equal(rows[2].injectedTokens, viewList[2].estimatedTokens)
  assert.equal(rows.every((row) => row.propensity === 1), true)

  // Existing journal events are untouched and new ones are appended after them.
  assert.deepEqual(journalEvents(enabledSession).map((entry) => entry.event), [
    'memory_view',
    'memory_decision',
    'inject_delta',
    'memory_view',
    'memory_decision',
    'inject_reentered',
    'memory_view',
    'memory_decision',
  ])
  assert.deepEqual(
    journalEvents(disabledSession).map((entry) => entry.event),
    ['inject_delta', 'inject_reentered'],
    'a disabled governor keeps the pre-existing events only',
  )
  enabled.governor.dispose()
  disabled.governor.dispose()
  process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
})

await checkAsync('built-in retrieval latency is measured around fetchRecall', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-fetch')
  let calls = 0
  const { governor } = makeGovernor({}, {
    fetchRecall: async () => {
      calls += 1
      await sleep(25)
      return FULL_RECALL
    },
  })
  const sessionId = 'obs-fetch'
  const decision = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1')] }),
  )
  assert.equal(calls, 1, 'the built-in lane was asked for recall')
  const rows = flushTrace(governor)
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.selectedAction, 'inject-full')
  assert.ok(row.retrievalLatencyMs >= 10, `the fetch round trip is measured (${row.retrievalLatencyMs}ms)`)
  assert.ok(row.retrievalLatencyMs < 5000, 'the latency is a sane wall-clock value')
  const delivered = deliveredRecallTexts(decision)
  assert.equal(delivered.length, 1)
  assert.equal(row.deliveredViewId, governor.views().latest(sessionId).viewId)
  assert.equal(governor.views().latest(sessionId).renderedText, delivered[0])
  governor.dispose()
  process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
})

await checkAsync('the repeat-skip and no-memory turns still record one trace each', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-repeat')
  const repeatSession = 'obs-repeat'
  const repeat = makeGovernor({ repeatThreshold: 0.9 })
  await repeat.governor.onPreStep(
    payloadFor(repeatSession),
    async () => ({ kind: 'enter', messages: [humanMessage('h1'), recallMessage('r1', FULL_RECALL)] }),
  )
  const suppressed = await repeat.governor.onPreStep(
    payloadFor(repeatSession),
    async () => ({ kind: 'enter', messages: [humanMessage('h2'), recallMessage('r2', FULL_RECALL)] }),
  )
  assert.equal(deliveredRecallTexts(suppressed).length, 0, 'the repeated recall was suppressed')
  const repeatRows = flushTrace(repeat.governor)
  assert.deepEqual(repeatRows.map((row) => row.selectedAction), ['inject-full', 'skip-repeat'])
  assert.equal(repeatRows[1].injectedTokens, 0)
  assert.equal('deliveredViewId' in repeatRows[1], false, 'a skip has no delivered view')
  assert.equal('snapshotId' in repeatRows[1], false)
  assert.equal(repeatRows[1].contextFeatures.repetitionRatio, 1)
  assert.equal(repeat.governor.views().list(repeatSession).length, 1)
  const repeatEvents = journalEvents(repeatSession)
  assert.deepEqual(repeatEvents.map((entry) => entry.event), ['memory_view', 'memory_decision', 'inject_skipped', 'memory_decision'])
  assert.equal(repeatEvents[3].viewId, null, 'the journal names "no view" explicitly')
  assert.equal(repeatEvents[3].action, 'skip-repeat')
  repeat.governor.dispose()

  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-none')
  const noneSession = 'obs-none'
  const none = makeGovernor()
  await none.governor.onPreStep(
    payloadFor(noneSession),
    async () => ({ kind: 'enter', messages: [humanMessage('h1')] }),
  )
  const noneRows = flushTrace(none.governor)
  assert.equal(noneRows.length, 1, 'a governed turn with no memory still records exactly one trace')
  assert.equal(noneRows[0].selectedAction, 'none')
  assert.equal(noneRows[0].injectedTokens, 0)
  assert.equal('deliveredViewId' in noneRows[0], false)
  assert.equal(none.governor.views().size, 0)
  assert.deepEqual(journalEvents(noneSession).map((entry) => entry.event), ['memory_decision'])
  none.governor.dispose()
  process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
})

await checkAsync('a budgeted view is traced as inject-view with omitted block ids', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-view')
  const sessionId = 'obs-view'
  const { governor } = makeGovernor({ maxInjectTokens: 160, viewPolicy: 'budgeted', repeatPolicy: 'inject', viewContextMessages: 8 })
  const blocks = Array.from({ length: 8 }, (_, index) => {
    const detail = index === 3
      ? 'delta accounting bug in lib/governor.js needs a fix'
      : `unrelated deployment trivia number ${index} about a retired service`
    return `### Section ${index}\n- ${detail}`
  })
  const decision = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1'), recallMessage('r1', blocks.join('\n\n'))] }),
  )
  const rows = flushTrace(governor)
  const row = rows[0]
  assert.equal(row.selectedAction, 'inject-view')
  assert.equal(row.contextFeatures.viewTrimmed, 1)
  assert.ok(row.contextFeatures.omittedBlocks > 0)
  assert.ok(row.contextFeatures.beforeTokens > row.contextFeatures.afterTokens)
  const [view] = governor.views().list(sessionId)
  assert.equal(view.deliveryMode, 'full')
  assert.ok(view.selectedFactIds.length >= 1, 'the matching block is selected')
  assert.ok(view.omittedFactIds.length >= 1, 'the trimmed-away blocks are recorded as omitted')
  assert.equal(row.deliveredViewId, view.viewId)
  assert.equal(row.injectedTokens, view.estimatedTokens)
  assert.equal(view.renderedText, deliveredRecallTexts(decision)[0])
  governor.dispose()
  process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
})

await checkAsync('the env kill switch disables the governor even when settings enable it', async () => {
  process.env.HINDSIGHT_TUNER_DECISION_TRACE = '0'
  const traceDir = join(scratch, 'gov-env-off')
  process.env.HINDSIGHT_TUNER_TRACE_DIR = traceDir
  try {
    const sessionId = 'obs-env-off'
    const { governor } = makeGovernor({ decisionTrace: true })
    const decision = await governor.onPreStep(
      payloadFor(sessionId),
      async () => ({ kind: 'enter', messages: [humanMessage('h1'), recallMessage('r1', FULL_RECALL)] }),
    )
    assert.equal(deliveredRecallTexts(decision).length, 1, 'memory is still injected')
    assert.equal(governor.views(), null)
    assert.equal(governor.traceWriter(), null)
    assert.deepEqual(journalEvents(sessionId), [])
    governor.dispose()
    assert.equal(existsSync(join(traceDir, DECISIONS_FILE)), false)
  } finally {
    delete process.env.HINDSIGHT_TUNER_DECISION_TRACE
    process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
  }
})

// --- v0.31 decisionTraceSegments config + writer wiring ----------------------

await checkAsync('decisionTraceSegments defaults to the writer default and reaches the governor writer', async () => {
  const normalized = normalizeConfig({}, {})
  assert.equal(normalized.decisionTraceSegments, DEFAULT_TRACE_MAX_SEGMENTS)
  assert.equal(DEFAULT_TRACE_MAX_SEGMENTS, 5, 'the writer default is the schema default')
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-segments-default')
  const { governor } = makeGovernor()
  try {
    const writer = governor.traceWriter()
    assert.ok(writer, 'tracing is on by default')
    assert.equal(writer.maxSegments, 5, 'an absent setting keeps the writer default')
  } finally {
    governor.dispose()
    process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
  }
})

await checkAsync('the configured decisionTraceSegments reaches the governor writer (1..10)', async () => {
  for (const segments of [1, 3, MAX_TRACE_SEGMENTS]) {
    process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, `gov-segments-${segments}`)
    const { governor } = makeGovernor({ decisionTraceSegments: segments })
    try {
      assert.equal(governor.traceWriter().maxSegments, segments, `${segments} arrives unchanged`)
    } finally {
      governor.dispose()
    }
  }
  // A value that bypassed apply() (e.g. an older host) is still clamped by the
  // writer instead of creating unbounded retention; apply() resets it before
  // the governor sees it in the normal path.
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'gov-segments-clamp')
  const { governor } = makeGovernor({ decisionTraceSegments: 11 })
  try {
    assert.equal(governor.traceWriter().maxSegments, MAX_TRACE_SEGMENTS)
  } finally {
    governor.dispose()
    process.env.HINDSIGHT_TUNER_TRACE_DIR = TRACE_ROOT
  }
})

check('the env override pins decisionTraceSegments and keeps an invalid raw value', () => {
  const fromEnv = normalizeConfig({ decisionTraceSegments: 7 }, { HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS: '3' })
  assert.equal(fromEnv.decisionTraceSegments, 3, 'HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS wins over the bundle row')
  const invalid = normalizeConfig({}, { HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS: 'abc' })
  assert.equal(invalid.decisionTraceSegments, 'abc', 'an unparseable override stays raw so validateSettings reports it')
  assert.equal(normalizeConfig({ decisionTraceSegments: 4 }, {}).decisionTraceSegments, 4, 'a bundle value passes through')
  const envText = normalizeConfig({}, { HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS: ' 10 ' })
  assert.equal(envText.decisionTraceSegments, 10, 'surrounding whitespace is trimmed')
})

check('validateSettings reports out-of-range decision-trace segment counts', () => {
  const issueFor = (settings) => validateSettings(settings).issues.filter((issue) => issue.field === 'decisionTraceSegments')
  for (const value of [0, 11, 2.5, 'abc', Number.NaN]) {
    const issues = issueFor({ decisionTraceSegments: value })
    assert.equal(issues.length, 1, `${JSON.stringify(value)} is reported`)
    assert.equal(issues[0].message, 'expected an integer between 1 and 10')
  }
  for (const value of [1, 5, 10]) {
    assert.deepEqual(issueFor({ decisionTraceSegments: value }), [], `${value} is accepted`)
  }
  assert.deepEqual(issueFor({}), [], 'an absent key is not an issue (normalizeConfig supplies the default)')
  assert.equal(validateConfig({ decisionTraceSegments: 11 }).length, 1, 'a copied shared-config value is validated too')
  assert.deepEqual(validateConfig({ decisionTraceSegments: 3 }), [])
})

await checkAsync('apply() resets an invalid decisionTraceSegments and journals the applied value', async () => {
  // Minimal DSH context: apply() needs `on`/`effect` only, and autoTune is off
  // so activation never writes the shared config. Each disposer flushes the
  // journal and closes the governor's trace writer.
  function applyWith(config) {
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
      // apply() registers a tool and a command with the host; give it inert
      // registries so activation stays observable but touches no real surface.
      inject(_deps, callback) {
        callback({
          tools: { register() {} },
          commands: { register() {} },
          agents: {},
          webServer: null,
          connection: null,
        })
        return () => {}
      },
    }
    apply(ctx, config)
    return () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // Shutdown is best effort; the activated row was already journaled.
        }
      }
    }
  }
  const lastActivated = () => {
    const rows = journalRows().filter((row) => row.event === 'activated')
    assert.ok(rows.length > 0, 'apply() journals one activated row')
    return rows[rows.length - 1]
  }

  for (const value of [0, 11, 2.5, 'abc']) {
    const dispose = applyWith({ autoTune: false, decisionTraceSegments: value })
    try {
      assert.equal(lastActivated().decisionTraceSegments, 5, `${JSON.stringify(value)} resets to the default 5`)
    } finally {
      dispose()
    }
  }
  const dispose = applyWith({ autoTune: false, decisionTraceSegments: 7 })
  try {
    assert.equal(lastActivated().decisionTraceSegments, 7, 'a valid value survives apply()')
  } finally {
    dispose()
  }
})

check('the config-docs guard documents decisionTraceSegments without shipping it', () => {
  const result = checkConfigDocs({ root: ROOT })
  assert.equal(result.ok, true, `config-docs problems: ${result.problems.join('; ')}`)
  // 73 with decisionTraceSegments, 74 with hierarchyReadAhead (v0.187), 76
  // with the two evidence-admission knobs (v0.189), 77 with negation (v0.190),
  // 78 with the hierarchy page limit (v0.196), 79 with the structure detail
  // knob (v0.197), 80 with the summary token cap (v0.207).
  assert.equal(result.rows, 80, 'the generated table covers every reference row')
  assert.equal(result.defaults.decisionTraceSegments, 5)
  assert.equal(result.shippedKeys.length, 29, 'no shipped key was added')
  assert.equal(result.shippedKeys.includes('decisionTraceSegments'), false, 'the bundled row leaves the writer default in force')
  assert.equal(result.shippedKeys.includes('hierarchyReadAhead'), false, 'read-ahead stays opt-in, not shipped')
})

check('createViewRegistry().latest tracks per-session and global latest across evictions and clear', () => {
  const reg = createViewRegistry({ limit: 3 })
  assert.equal(reg.latest(), null)
  assert.equal(reg.latest('s1'), null)
  const make = (sessionId, sequence) => ({
    sessionId,
    snapshotId: `${sessionId}:snapshot:${sequence}`,
    policyVersion: POLICY_VERSION,
    sequence,
    renderedText: `rendered ${sessionId} #${sequence}`,
    estimatedTokens: 12,
    deliveryMode: 'full',
  })
  const v1 = reg.next(make('s1', 1))
  const v2 = reg.next(make('s2', 1))
  assert.equal(reg.latest('s1')?.viewId, v1.viewId)
  assert.equal(reg.latest('s2')?.viewId, v2.viewId)
  assert.equal(reg.latest()?.viewId, v2.viewId)

  const v3 = reg.next(make('s2', 2))
  assert.equal(reg.latest('s2')?.viewId, v3.viewId)
  // Adding a 4th view evicts v1 (the only view for s1), clearing latest('s1') cleanly.
  const v4 = reg.next(make('s3', 1))
  assert.equal(reg.size, 3)
  assert.equal(reg.latest('s1'), null)
  assert.equal(reg.latest('s2')?.viewId, v3.viewId)
  assert.equal(reg.latest('s3')?.viewId, v4.viewId)
  assert.equal(reg.latest()?.viewId, v4.viewId)

  reg.clear()
  assert.equal(reg.latest(), null)
  assert.equal(reg.latest('s2'), null)
  assert.equal(reg.latest('s3'), null)
})

console.log('observability: all checks passed')

/**
 * Fact-to-MemoryView identity link (v0.27.0).
 *
 * The Fact Registry proves a claim, but attribution needs to survive the trip
 * through a recall: the governor sees plain recalled text, not a fact id. The
 * seed bridge writes a `[[fact:fact-...]]` anchor into each verified-fact
 * document; this suite pins the governor side of that bridge:
 *
 *   1. the anchor helpers are bounded, case-tolerant at the format boundary and
 *      extract ids in document order;
 *   2. the MemoryView registry accepts real `fact-<16 hex>[-<n>]` ids alongside
 *      the existing 16-hex provisional ids, rejects malformed values, normalises
 *      fact-id spelling and keeps the public record shape unchanged;
 *   3. a delivered view prefers real fact ids for anchored lines and only falls
 *      back to the provisional line hash when a line carries no anchor — and
 *      the governance text itself is untouched (anchors are just text);
 *   4. omitted ids from a pre-trim text follow the same rule (anchored facts that
 *      were cut are recorded as real ids), and decision traces still validate;
 *   5. ordinary (unanchored) recall keeps producing provisional ids only, so
 *      pre-v0.27 views are unchanged.
 *
 * Anchors are an identity *hint*: ordinary text can contain a forged anchor, and
 * neither the anchor module nor the governor verifies registry existence. That
 * is intentional for a record-only bridge; consumers must resolve the id before
 * attributing evidence. Scratch DSH_HOME/trace dirs only; run with
 * `node test/fact-link.mjs`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-link-'))
const fakeHome = join(scratch, 'fake-home')
process.env.DSH_HOME = join(scratch, 'dsh-home')
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome
delete process.env.HINDSIGHT_TUNER_DECISION_TRACE
process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-default')

const {
  FACT_ANCHOR_PREFIX,
  MAX_ANCHOR_IDS,
  extractFactIds,
  factAnchor,
  isFactId,
  stripFactAnchors,
} = await import('../lib/facts/anchor.js')
const {
  MAX_SELECTED_FACT_IDS,
  createViewRegistry,
  factIdsForLines,
  provisionalFactId,
} = await import('../lib/governor/view-registry.js')
const { validateDecisionTrace } = await import('../lib/observability/trace.js')
const { estimateTokens } = await import('../lib/tokens.js')
const { createGovernor } = await import('../lib/governor.js')
const { flushJournal } = await import('../lib/log.js')

process.on('exit', () => {
  try { flushJournal() } catch { /* diagnostics only */ }
  rmSync(scratch, { recursive: true, force: true })
})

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

async function checkAsync(name, body) {
  try {
    await body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

const FACT_A = 'fact-0123456789abcdef'
const FACT_B = 'fact-fedcba9876543210-2'

// --- 1. anchor helpers ------------------------------------------------------
check('anchor helpers: format check, anchor rendering, bounded extraction', () => {
  assert.equal(FACT_ANCHOR_PREFIX, '[[fact:')
  assert.equal(isFactId(FACT_A), true)
  assert.equal(isFactId(FACT_B), true, 'collision-suffixed ids are registry-shaped')
  assert.equal(isFactId('fact-0123456789abcdef-999'), true)
  assert.equal(isFactId(FACT_A.toUpperCase()), true, 'the format check is case-insensitive at the boundary')
  assert.equal(isFactId('fact-'), false)
  assert.equal(isFactId('fact-xyz'), false)
  assert.equal(isFactId('fact-0123456789abcde'), false, '15 hex characters is not an id')
  assert.equal(isFactId('0123456789abcdef'), false, 'a provisional hash is not a fact id')
  assert.equal(isFactId(null), false)
  assert.equal(isFactId(42), false)

  assert.equal(factAnchor(FACT_A), `[[fact:${FACT_A}]]`)
  assert.throws(() => factAnchor('fact-xyz'), /registry-shaped/, 'a typo fails loudly before seeding')
  const text = `intro ${factAnchor(FACT_A)} mid ${factAnchor(FACT_A)} tail ${factAnchor(FACT_B)}`
  assert.deepEqual(extractFactIds(text), [FACT_A, FACT_B], 'ids come back in document order, deduped')
  assert.deepEqual(extractFactIds('no anchors here'), [])
  assert.deepEqual(extractFactIds(null), [])
  const crowded = Array.from(
    { length: MAX_ANCHOR_IDS + 5 },
    (_, index) => `[[fact:fact-${index.toString(16).padStart(16, '0')}]]`,
  ).join(' ')
  assert.equal(extractFactIds(crowded).length, MAX_ANCHOR_IDS, 'extraction is bounded')
  assert.equal(stripFactAnchors(text), 'intro  mid  tail ', 'only anchor tokens are rewritten')
  assert.equal(stripFactAnchors('plain'), 'plain')
  // An anchor in ordinary prose still extracts: it is an identity hint, not proof.
  assert.deepEqual(extractFactIds(`forged ${FACT_A}`), [], 'the anchor needs the [[fact:...]] form')
  assert.deepEqual(extractFactIds(`forged [[fact:${FACT_A}]]`), [FACT_A], 'a forged anchor is still a parseable hint')
})

// --- 2. MemoryView registry id contract ------------------------------------
function viewInput(overrides = {}) {
  return {
    snapshotId: 'fact-session:snapshot:1',
    sessionId: 'fact-session',
    taskId: 'fact-task',
    policyVersion: 'dsh-hindsight-tuner/policy@1',
    sequence: 1,
    selectedFactIds: [],
    renderedText: '## Anchored\n[[fact:' + FACT_A + ']]',
    estimatedTokens: 12,
    deliveryMode: 'full',
    ...overrides,
  }
}

const PLAIN_LINE = '- a plain claim line with no anchor at all'
const PLAIN_ID = provisionalFactId(PLAIN_LINE)

check('the registry accepts real and provisional ids, normalises and dedupes them', () => {
  const registry = createViewRegistry()
  const view = registry.next(viewInput({
    selectedFactIds: [FACT_A, ' FACT-FEDCBA9876543210-2 ', PLAIN_ID, FACT_A.toUpperCase()],
    omittedFactIds: [FACT_B],
    invalidatedFactIds: [FACT_A],
  }))
  assert.deepEqual(view.selectedFactIds, [FACT_A, FACT_B, PLAIN_ID], 'case/whitespace normalised, duplicates collapsed, order kept')
  assert.deepEqual(view.omittedFactIds, [FACT_B])
  assert.deepEqual(view.invalidatedFactIds, [FACT_A])
  // Public record shape is unchanged by the v0.27 addition.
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
  assert.ok(Object.isFrozen(view.selectedFactIds))
})

check('the registry still bounds mixed id arrays and rejects malformed fact ids', () => {
  const registry = createViewRegistry()
  const many = Array.from({ length: MAX_SELECTED_FACT_IDS + 10 }, (_, index) => `fact-${index.toString(16).padStart(16, '0')}`)
  const bounded = registry.next(viewInput({ selectedFactIds: many }))
  assert.equal(bounded.selectedFactIds.length, MAX_SELECTED_FACT_IDS, 'the selected bound is preserved')
  const omitted = registry.next(viewInput({
    selectedFactIds: [FACT_A],
    omittedFactIds: many,
  }))
  assert.ok(omitted.omittedFactIds.length <= 64, 'the omitted bound is preserved')

  for (const bad of [
    'fact-',
    'fact-xyz',
    'fact-0123456789abcde',
    'fact-0123456789abcdef-1234',
    'fact-0123456789abcdef-',
    'fact-0123456789abcdef-12x',
    'ABCDEF0123456789',
    42,
  ]) {
    assert.throws(
      () => registry.next(viewInput({ selectedFactIds: [bad] })),
      /memory-view: selectedFactIds/,
      `malformed id must be rejected: ${JSON.stringify(bad)}`,
    )
  }
  assert.throws(
    () => registry.next(viewInput({ omittedFactIds: ['fact-nope'] })),
    /memory-view: omittedFactIds/,
    'malformed omitted ids are rejected too',
  )
  // The anchor helper's documented format accepts 1..3-digit suffixes; the
  // registry reuses it instead of duplicating a stricter pattern.
  assert.equal(isFactId('fact-0123456789abcdef-2'), true)
  assert.equal(isFactId('fact-0123456789abcdef-0'), true)
})

check('the line helper stays provisional-only and the registry keeps plain views unchanged', () => {
  // factIdsForLines is the pre-v0.27 plain-line helper: the governor owns the
  // anchor rule, so the helper's documented behavior must not change.
  assert.deepEqual(factIdsForLines([PLAIN_LINE]), [PLAIN_ID])
  const markerLine = `[[fact:${FACT_A}]]`
  assert.deepEqual(factIdsForLines([markerLine]), [provisionalFactId(markerLine)], 'the helper does not parse anchors')
  const registry = createViewRegistry()
  const plain = registry.next(viewInput({ selectedFactIds: [PLAIN_ID], renderedText: 'plain recall body' }))
  assert.deepEqual(plain.selectedFactIds, [PLAIN_ID], 'a plain view records exactly what it was given')
})

// --- 3. Governor integration ------------------------------------------------
const METER = { mode: 'fast', measure: estimateTokens, count: estimateTokens, fastCount: estimateTokens }

const BASE_SETTINGS = {
  maxInjectTokens: 4000,
  budgetPolicy: 'off',
  repeatPolicy: 'inject',
  repeatThreshold: 0.9,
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

function makeGovernor(settings = {}) {
  return createGovernor({ ...BASE_SETTINGS, ...settings }, makeStats(), METER)
}

function humanMessage(id, text) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function recallMessage(id, text) {
  return { id, role: 'user', source: { kind: 'plugin:hindsight', form: 'recall' }, content: [{ type: 'text', text }] }
}

function payloadFor(sessionId) {
  return { agent: { session: { header: { id: sessionId, cwd: scratch } } } }
}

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
  return writer.read({ limit: 20 })
}

function journalEvents(sessionId) {
  flushJournal()
  const file = join(process.env.DSH_HOME, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter((entry) => entry && entry.session === sessionId)
}

const PROMPT = 'Fix the delta accounting bug in lib/governor.js'
const CLAIM_A = '- keep diffs small and update the changelog'
const CLAIM_B = '- the governor caps tokens at the configured ceiling'
const PLAIN_NOTE = '- an ordinary recalled line with no anchor at all'
const ANCHORED_RECALL = [
  '### Fact: diff hygiene',
  `[[fact:${FACT_A}]]`,
  CLAIM_A,
  '',
  '### Fact: token budget',
  `[[fact:${FACT_B}]]`,
  CLAIM_B,
  '',
  '### Plain note',
  PLAIN_NOTE,
].join('\n')
const PLAIN_RECALL = stripFactAnchors(ANCHORED_RECALL)

await checkAsync('a delivered view prefers real fact ids for anchored lines', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-anchored')
  const sessionId = 'fact-link-anchored'
  const governor = makeGovernor()
  const decision = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', ANCHORED_RECALL)] }),
  )
  const view = governor.views().latest(sessionId)
  assert.ok(view, 'a view was registered')
  const delivered = deliveredRecallTexts(decision)
  assert.equal(delivered.length, 1)
  assert.equal(view.renderedText, delivered[0], 'the view records the delivered text')
  assert.ok(delivered[0].includes(factAnchor(FACT_A)), 'anchors reach the model as ordinary text (no stripping)')

  const ids = view.selectedFactIds
  assert.ok(ids.includes(FACT_A), 'the anchored fact id is recorded')
  assert.ok(ids.includes(FACT_B), 'the collision-suffixed fact id is recorded')
  assert.equal(ids.includes(provisionalFactId(`[[fact:${FACT_A}]]`)), false, 'an anchor line does not also contribute a provisional hash')
  assert.ok(ids.includes(provisionalFactId(CLAIM_A)), 'a claim line without an anchor keeps its provisional id')
  assert.ok(ids.includes(provisionalFactId(PLAIN_NOTE)), 'a plain line keeps its provisional id')
  assert.ok(ids.includes(provisionalFactId('### Fact: diff hygiene')), 'headings keep provisional ids too')
  assert.equal(new Set(ids).size, ids.length, 'ids are deduped')

  // Document order: heading -> real id -> claim -> next heading -> next real id.
  const at = (id) => ids.indexOf(id)
  assert.ok(at(provisionalFactId('### Fact: diff hygiene')) < at(FACT_A))
  assert.ok(at(FACT_A) < at(provisionalFactId(CLAIM_A)))
  assert.ok(at(provisionalFactId(CLAIM_A)) < at(provisionalFactId('### Fact: token budget')))
  assert.ok(at(FACT_A) < at(FACT_B), 'anchors stay in document order')
  assert.ok(
    ids.every((id) => /^fact-[0-9a-f]{16}(?:-\d{1,3})?$/.test(id) || /^[0-9a-f]{16}$/.test(id)),
    'every recorded id is either a real fact id or a provisional one',
  )
  governor.dispose()
})

await checkAsync('anchors are just text: governance output is identical once anchors are stripped', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-compare')
  const anchored = makeGovernor()
  const plain = makeGovernor()
  const anchoredDecision = await anchored.onPreStep(
    payloadFor('fact-link-compare-anchored'),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', ANCHORED_RECALL)] }),
  )
  const plainDecision = await plain.onPreStep(
    payloadFor('fact-link-compare-plain'),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', PLAIN_RECALL)] }),
  )
  assert.equal(
    stripFactAnchors(deliveredRecallTexts(anchoredDecision)[0]),
    deliveredRecallTexts(plainDecision)[0],
    'the governor does not rewrite, reorder or drop anchored text',
  )
  const anchoredRow = flushTrace(anchored)[0]
  const plainRow = flushTrace(plain)[0]
  assert.equal(anchoredRow.selectedAction, plainRow.selectedAction, 'the same governance action is taken')
  assert.equal(anchoredRow.propensity, plainRow.propensity)
  assert.equal(validateDecisionTrace(anchoredRow).ok, true, 'the decision trace still validates')
  const anchoredView = anchored.views().latest('fact-link-compare-anchored')
  assert.equal(anchoredRow.deliveredViewId, anchoredView.viewId)
  assert.ok(plain.views().latest('fact-link-compare-plain').selectedFactIds.every((id) => /^[0-9a-f]{16}$/.test(id)), 'plain recall yields provisional ids only')
  anchored.dispose()
  plain.dispose()
})

await checkAsync('a view records the fact id of an anchored block omitted by trimming', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-omitted')
  const sessionId = 'fact-link-omitted'
  const blocks = Array.from({ length: 8 }, (_, index) => {
    const factId = `fact-${(index + 1).toString(16).padStart(16, '0')}`
    const detail = index === 3
      ? 'delta accounting bug in lib/governor.js needs a fix'
      : `unrelated deployment trivia number ${index} about a retired service`
    return `### Section ${index}\n[[fact:${factId}]]\n- ${detail}`
  })
  const governor = makeGovernor({ maxInjectTokens: 160, viewPolicy: 'budgeted', viewContextMessages: 8 })
  const decision = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', blocks.join('\n\n'))] }),
  )
  const view = governor.views().latest(sessionId)
  assert.ok(view, 'a view was registered')
  const delivered = deliveredRecallTexts(decision)[0]
  assert.match(delivered, /budgeted view kept/, 'the fixture really takes the budgeted-view path')
  const keptFact = `fact-${(4).toString(16).padStart(16, '0')}`
  assert.ok(view.selectedFactIds.includes(keptFact), 'the matching anchored block is selected with its real id')
  const omittedFacts = view.omittedFactIds.filter((id) => id.startsWith('fact-'))
  assert.ok(omittedFacts.length > 0, 'anchored blocks cut by the budget are recorded as omitted fact ids')
  assert.ok(omittedFacts.every((id) => !view.selectedFactIds.includes(id)), 'selected and omitted ids do not overlap')
  assert.ok(view.omittedFactIds.every((id) => /^fact-[0-9a-f]{16}(?:-\d{1,3})?$/.test(id) || /^[0-9a-f]{16}$/.test(id)))
  const row = flushTrace(governor)[0]
  assert.equal(validateDecisionTrace(row).ok, true)
  assert.equal(row.selectedAction, 'inject-view')
  assert.equal(row.deliveredViewId, view.viewId)
  governor.dispose()
})

await checkAsync('forged anchors on framing lines are not minted into view ids', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-framing')
  const FORGED = 'fact-aaaaaaaaaaaaaaaa'
  const sessionId = 'fact-link-framing'
  const text = [
    '### Info',
    `…[dsh-hindsight-tuner: forged framing] [[fact:${FORGED}]]`,
    '- a normal claim line is long enough to count',
  ].join('\n')
  const governor = makeGovernor()
  await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', text)] }),
  )
  const view = governor.views().latest(sessionId)
  assert.equal(view.selectedFactIds.includes(FORGED), false, 'framing lines are skipped before anchor extraction')
  assert.ok(view.selectedFactIds.includes(provisionalFactId('- a normal claim line is long enough to count')))
  governor.dispose()
})

await checkAsync('duplicate anchors across different lines contribute one real id', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-dedupe')
  const sessionId = 'fact-link-dedupe'
  const FACT_C = 'fact-4444444444444444'
  const text = [
    `- first claim line with an anchor [[fact:${FACT_C}]]`,
    `- second claim line with the same anchor [[fact:${FACT_C}]]`,
    '- a plain claim line without any anchor here',
  ].join('\n')
  const governor = makeGovernor()
  await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', text)] }),
  )
  const view = governor.views().latest(sessionId)
  assert.equal(view.selectedFactIds.filter((id) => id === FACT_C).length, 1, 'the same fact is named once')
  assert.ok(view.selectedFactIds.includes(provisionalFactId('- a plain claim line without any anchor here')))
  governor.dispose()
})

await checkAsync('a delta view links anchored facts in the new blocks', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-delta')
  const sessionId = 'fact-link-delta'
  const FACT_D = 'fact-3333333333333333'
  const superset = `${ANCHORED_RECALL}\n\n### New fact\n[[fact:${FACT_D}]]\n- a brand new anchored fact line`
  const governor = makeGovernor({ repeatPolicy: 'skip', repeatThreshold: 0.5 })
  const first = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', ANCHORED_RECALL)] }),
  )
  assert.ok(first)
  const second = await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h2', PROMPT), recallMessage('r2', superset)] }),
  )
  const delta = deliveredRecallTexts(second)[0]
  assert.match(delta, /new-facts delta/, 'the fixture exercises the delta path')
  const fullView = governor.views().list(sessionId)[0]
  const deltaView = governor.views().latest(sessionId)
  assert.equal(deltaView.deliveryMode, 'delta')
  assert.equal(deltaView.baseViewId, fullView.viewId)
  assert.ok(deltaView.selectedFactIds.includes(FACT_D), 'the new anchored fact is named by the delta view')
  assert.ok(deltaView.omittedFactIds.includes(FACT_A), 'the repeated anchored facts are recorded as omitted')
  const row = flushTrace(governor)[1]
  assert.equal(validateDecisionTrace(row).ok, true)
  assert.equal(row.selectedAction, 'inject-delta')
  assert.equal(row.deliveredViewId, deltaView.viewId)
  governor.dispose()
})

await checkAsync('the journal names the same view id and the trace stays content-free', async () => {
  process.env.HINDSIGHT_TUNER_TRACE_DIR = join(scratch, 'trace-journal')
  const sessionId = 'fact-link-journal'
  const governor = makeGovernor()
  await governor.onPreStep(
    payloadFor(sessionId),
    async () => ({ kind: 'enter', messages: [humanMessage('h1', PROMPT), recallMessage('r1', ANCHORED_RECALL)] }),
  )
  const view = governor.views().latest(sessionId)
  const row = flushTrace(governor)[0]
  const events = journalEvents(sessionId)
  assert.deepEqual(events.map((entry) => entry.event), ['memory_view', 'memory_decision'])
  assert.equal(events[0].viewId, view.viewId)
  assert.equal(events[0].mode, 'full')
  assert.equal(events[1].traceId, row.traceId)
  assert.equal(events[1].viewId, view.viewId)
  const traceFile = governor.traceWriter().file
  const rawTrace = readFileSync(traceFile, 'utf8')
  assert.equal(rawTrace.includes(FACT_A), false, 'fact ids in a view do not leak into the content-free trace file')
  assert.equal(rawTrace.includes('keep diffs small'), false, 'no recall text in the trace file')
  governor.dispose()
})

check('no user-home writes and scratch isolation', () => {
  assert.equal(existsSync(fakeHome), false, 'nothing was written under the fake HOME')
  assert.equal(String(process.env.DSH_HOME).startsWith(scratch), true)
})

console.log(`fact link: ${checks.length} checks passed`)

/**
 * Per-turn memory governor (`agent/pre-step`).
 *
 * Enforces the shared token ceiling (`maxInjectTokens`), adaptive/scenario tiers,
 * repeat/delta governance, compaction re-entry, verification envelope framing,
 * monotonic snapshot headers, and optional built-in recall injection when no
 * external memory plugin injected into the turn.
 */

import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import {
  DELTA_MARKER,
  GLOBAL_PREF_OPEN,
  MEMORY_ENVELOPE_CLOSE,
  REENTRY_MARKER,
  REENTRY_MARKER_MIN,
  REENTRY_PREFIX,
  VERIFY_REMINDER,
  capGlobalPreferenceBlock,
  escapeEnvelopeBoundaries,
  escapeSnapshotHeaders,
  leadingPrefix,
  splitGlobalPreferenceBlock,
  stripRuntimePrefixes,
  withSnapshotHeader,
} from './envelope.js'
import { extractFactIds } from './facts/anchor.js'
import { createViewRegistry, FACT_ID_SOURCE_CHARS, provisionalFactId } from './governor/view-registry.js'
import {
  normalizeUtilityAlpha,
  normalizeUtilityWeights,
  resolveViewPolicy,
  utilityView,
} from './governor/utility.js'
import { classifyQueryGrain, hierarchyView , stripEvidenceScoreMarkers } from './retrieval/hierarchy.js'
import { record } from './log.js'
import {
  DECISION_ACTIONS,
  POLICY_VERSION,
  createDecisionTraceWriter,
  decisionTraceEnabled,
} from './observability/trace.js'
import { chooseScenario } from './scenario.js'
import {
  allocateBudget,
  buildRecoverableMarker,
  queryRelevance,
  repetitionRatio,
  selectSectionsByQuery,
  substantiveLines,
  subtractRepeated,
  trimToBudget,
  trimmedLineSet,
} from './tokens.js'
import { budgetedView, taskContextText } from './view.js'

const MAX_REMEMBERED_SESSIONS = 40
// Remembered message ids per session; enough to tell "this recall existed in an
// earlier turn" from "this recall is new", without holding arbitrary history.
const MAX_SEEN_IDS = 400
const RAW_MEMORY_LIMIT = 50_000
// A pause this long almost certainly means the host's prefix cache is cold and
// the user came back to a different question; memory policy state from the old
// exchange (a cut cooldown, a light tier) should not follow them into it.
const IDLE_RESET_MS = 20 * 60 * 1000
// Provenance/framing lines are produced by this plugin, not recalled memory:
// they must never become provisional fact ids. Matched by prefix because the
// banner variants carry a trailing explanation.
const FRAMING_LINE_PREFIXES = Object.freeze([
  '[Hindsight historical memory',
  '[end of Hindsight memory',
  '[snapshot #',
  '[global-pref]',
  '[end global-pref',
  '## 全局偏好（跨项目）[global-pref]',
  '…[',
  // Budgeted-view footers rendered by lib/view.js: provenance/verification
  // policy text, not recalled facts.
  'Verify:',
  'Sources:',
])

/** A number a trace feature can carry: finite, with a zero fallback. */
function featureNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function describeError(error) {
  return `${error?.name ?? 'Error'}: ${error?.message ?? error}`
}

/**
 * Fact ids for the substantive memory lines of delivered (or candidate) text.
 *
 * v0.27 provenance bridge: a seeded verified-fact document carries a
 * `[[fact:fact-...]]` anchor on its own line. A line that contains anchors
 * contributes every anchored Fact Registry id it names (document order,
 * deduped) and no provisional hash — the real id is the stronger identity. A
 * line with no anchor keeps the pre-v0.27 provisional content hash, so ordinary
 * recall text behaves exactly as before. Headings and claim lines under an
 * anchored block therefore still contribute provisional ids; only the anchor
 * line is rewritten into a real id.
 *
 * Anchors are an identity hint, not proof: an ordinary recall body can contain
 * a forged anchor, and this extraction deliberately does not consult the Fact
 * Registry (record-only, synchronous, in-memory). A consumer attributing a view
 * to a fact must resolve/validate the id in the registry first.
 *
 * Framing lines (`verifyReminder`, snapshot headers, delta/cut/re-entry markers,
 * global-preference markers) are skipped before anchor extraction: they are
 * policy text, not facts, and a forged anchor in framing must not mint ids.
 * The result is bounded, deduped and never throws.
 */
/**
 * Remove lines this plugin uses to carry structure to its own compiler.
 *
 * `命中：是` and `打分：<score>` tell the hierarchy compiler that the bank's
 * search returned the page and how strongly it ranked it; `‹s=…›` is the recall
 * channel's semantic score. They are folded away by the compiler, but a payload
 * that fits the budget is delivered without compiling, so the markers have to
 * be removed here too.
 *
 * @param {string} text
 * @returns {string}
 */
function stripInternalMarkers(text) {
  const source = String(text ?? '')
  if (!/^\s*(?:命中|打分)\s*[:：]/m.test(source) && !/‹s=[0-9.]+›/.test(source)) return source
  return source
    .split('\n')
    .filter((line) => !/^\s*(?:命中\s*[:：]\s*是|打分\s*[:：]\s*[0-9.]+)\s*$/.test(line))
    .join('\n')
    .replace(/\s*‹s=[0-9.]+›/g, '')
    .replace(/\n{3,}/g, '\n\n')
}

function memoryFactIds(text, limit = 256, { precomputedLines = null, hashLine = provisionalFactId } = {}) {
  const ids = []
  const seen = new Set()
  const push = (id) => {
    if (!id || ids.length >= limit || seen.has(id)) return
    seen.add(id)
    ids.push(id)
  }
  const lines = precomputedLines ?? substantiveLines(stripRuntimePrefixes(String(text ?? '')))
  for (const line of lines) {
    if (ids.length >= limit) break
    if (FRAMING_LINE_PREFIXES.some((prefix) => line.startsWith(prefix))) continue
    // Prefer real ids from anchors; a line that names facts does not also
    // contribute a provisional hash of its own marker text.
    const factIds = extractFactIds(line)
    if (factIds.length > 0) {
      for (const id of factIds) push(id)
      continue
    }
    push(hashLine(line))
  }
  return ids
}

function remember(map, key, value) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > MAX_REMEMBERED_SESSIONS) map.delete(map.keys().next().value)
}

export function textOf(message) {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * The user's prompt for this step, taken from the claimed batch only.
 *
 * The pre-step payload carries the exclusive batch claimed for the step, not the
 * whole conversation, so this is a small, current sample of what the model is
 * being asked to do. A step whose batch has no user message (a tool continuation)
 * reads as an empty prompt.
 */
export function claimPrompt(messages, limit = 4000) {
  const parts = []
  for (let index = messages.length - 1; index >= 0 && parts.length < 2; index -= 1) {
    const message = messages[index]
    if (message?.source?.kind !== 'user') continue
    const text = textOf(message)
    if (text) parts.unshift(text)
  }
  return parts.join('\n').slice(0, limit)
}

/** The newest user message only. Grain weights follow the question being asked, not an older turn that asked for a summary or a relation. */
function latestUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.source?.kind !== 'user') continue
    const text = textOf(message)
    if (text) return text
  }
  return ''
}

/**
 * A short continuation prompt that carries no topic of its own.
 *
 * After "继续 / go on" the prompt may name one or more generic improvement
 * actions, chained with a conjunction ("继续优化和提升", "优化提升",
 * "fix and test"). Those verbs ask to keep improving without saying what to
 * improve; a real topic left anywhere in the prompt ("继续优化和提升层级
 * 索引效果") still fails the anchored match and keeps its own query.
 */
const CONTINUATION_PROMPT_LIMIT = 48
const CONTINUATION_ACTION = '(?:优化|提升|改进|改善|完善|增强|加强|打磨|迭代|升级|重构|分析|推进|做|完成|执行|处理|排查|修复|测试|验证|继续|下去|看看|看下|查一下|查查|跑一下|试试|开始|干活|工作|跑|剩余|余下的?|剩下的?|收尾|扫尾|跟进|debug|fix|test|review|work|working|it|this|the\\s+work|the\\s+task)'
const CONTINUATION_GAP = '[\\s，,、-]*'
const CONTINUATION_JOIN = `(?:${CONTINUATION_GAP}(?:(?:和|与|及|并|并且|以及|还有|and)${CONTINUATION_GAP})?)?`
const CONTINUATION_PROMPT_RE = new RegExp(
  '^(?:请)?(?:继续|接着|往下|go\\s+on|continue|keep\\s+going|carry\\s+on|proceed)'
  + '[\\s，,。.!！~～:：、-]*'
  + `(?:${CONTINUATION_ACTION}+${CONTINUATION_JOIN})*`
  + '(?:一下|下|吧|呀|啊|呢|哈)?'
  + '[\\s，,。.!！~～:：、-]*$',
  'i',
)
const ACKNOWLEDGEMENT_PROMPT_RE = /^(?:好的?|行|可以|嗯+|对|是的|需要|开始|做吧|来吧|确认|ok(?:ay)?|yes|sure|do\s+it|go\s+ahead)$/i
const PRIOR_PROMPT_LIMIT = 2
const PRIOR_PROMPT_CHARS = 1600

/**
 * Whether a user prompt only asks the assistant to keep going.
 *
 * "继续 / 继续优化 / go on / 好的" carry no topic; retrieval needs the request
 * being continued. A prompt that names its own topic ("继续优化层级索引效果")
 * is not a bare continuation and keeps its own query.
 */
export function isContinuationPrompt(text) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return false
  if (raw.length <= CONTINUATION_PROMPT_LIMIT && CONTINUATION_PROMPT_RE.test(raw)) return true
  const compact = raw.replace(/[\s，,。.!！?？、~～]+/g, '')
  return compact.length <= 12 && ACKNOWLEDGEMENT_PROMPT_RE.test(compact)
}

function userEventPrompt(event) {
  if (event?.type !== 'user/message' || event?.data?.source?.kind !== 'user') return ''
  const content = event?.data?.content ?? event?.data?.message?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** Recent substantive user prompts from the session log, oldest first. */
function priorUserPrompts(session, current, limit = PRIOR_PROMPT_LIMIT) {
  const events = sessionEvents(session)
  const prompts = []
  const seen = new Set(current ? [current] : [])
  for (let index = events.length - 1; index >= 0 && prompts.length < limit; index -= 1) {
    const text = userEventPrompt(events[index])
    if (!text || seen.has(text) || isContinuationPrompt(text)) continue
    seen.add(text)
    prompts.unshift(text.slice(0, PRIOR_PROMPT_CHARS))
  }
  return prompts
}

/**
 * Retrieval/view query for this step.
 *
 * The claimed batch holds only the current turn, so a bare "继续" would query
 * Hindsight for the word "continue" and inject unrelated generic pages. A
 * continuation reuses the most recent substantive user prompts from the
 * session log, while every ordinary prompt keeps the exact batch-only query
 * and a tool-continuation step (no user message) keeps an empty one.
 */
export function resolveTurnQuery(messages, session) {
  const queryText = claimPrompt(messages)
  const latest = latestUserText(messages) || queryText
  if (!queryText || !isContinuationPrompt(latest)) {
    return { queryText, grainText: latest || queryText, prior: [], continuation: false }
  }
  const prior = priorUserPrompts(session, latest)
  if (prior.length === 0) {
    return { queryText, grainText: latest || queryText, prior: [], continuation: false }
  }
  const enriched = [...prior, latest].join('\n').slice(0, 4000)
  return { queryText: enriched, grainText: enriched, prior, continuation: true }
}

/**
 * True when the previous turn did not hand the model the whole recall.
 *
 * `lastCapped` covers a plain tail cut; `lastOmittedBlocks` covers a budgeted
 * view that deliberately kept only the blocks matching that turn's query.
 */
export function hadOmittedContent(session) {
  return Boolean(session?.lastCapped || (session?.lastOmittedBlocks ?? 0) > 0)
}

/**
 * Pick this turn's ceiling from the tier table.
 *
 * Tiers can only lower the configured ceiling — they never bypass
 * `maxInjectTokens`. A post-cut cooldown drops one turn to `light`, then steps
 * up through `normal` so a single large turn cannot lock a session in `light`.
 */
export function chooseTier(
  tiers,
  session,
  text,
  total,
  { shadowed = null, precomputedOverlap = null, precomputedSame = null } = {},
) {
  const size = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
  const light = size(tiers?.light)
  const normal = size(tiers?.normal)
  const deep = size(tiers?.deep)
  let overlap = 0
  if (session.turns > 0) {
    if (typeof precomputedOverlap === 'number' && Number.isFinite(precomputedOverlap)) {
      overlap = precomputedOverlap
    } else {
      const cleanText = stripRuntimePrefixes(text)
      // After a delta turn `lastInjectedText` is only the novel fragment.
      // What the model has actually seen is the cumulative base + deltas.
      const previous = shadowed
        ? ''
        : (session.seenSubstantiveSet ?? stripRuntimePrefixes(session.lastInjectedText || session.lastRaw))
      if (previous) {
        const sameRecall = precomputedSame !== null
          ? precomputedSame
          : (!shadowed && !hadOmittedContent(session) && Boolean(session.lastRaw) && cleanText.slice(0, RAW_MEMORY_LIMIT) === session.lastRaw)
        overlap = sameRecall ? 1 : repetitionRatio(previous, cleanText)
      }
    }
  }

  if (session.turns === 0) {
    return { name: 'deep', ceiling: deep, reason: 'first recall of the session, nothing is in context yet' }
  }
  if (overlap >= 0.6) {
    return { name: 'light', ceiling: light, reason: `${Math.round(overlap * 100)}% of this recall repeats what is in context` }
  }
  if (!shadowed && session.lastCapped && (session.cutCooldowns ?? 0) === 0) {
    return { name: 'light', ceiling: light, cooldown: true, reason: 'the previous recall had to be cut' }
  }
  if (overlap >= 0.3) {
    return { name: 'normal', ceiling: normal, reason: `${Math.round(overlap * 100)}% of this recall overlaps the previous one` }
  }
  if (total <= light) return { name: 'light', ceiling: light, reason: 'fits the light ceiling' }
  if (!shadowed && session.lastCapped && (session.cutCooldowns ?? 0) > 0) {
    return { name: 'normal', ceiling: normal, reason: 'stepping back up after a cut' }
  }
  if (total <= normal) return { name: 'normal', ceiling: normal, reason: 'fits the normal ceiling' }
  return { name: 'deep', ceiling: deep, reason: 'larger than the normal ceiling' }
}

/** Session events for the current agent, when the host exposes them. */
function sessionEvents(session) {
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

function eventText(event) {
  const content = event?.data?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const block = content.find((entry) => entry?.type === 'text')
    return typeof block?.text === 'string' ? block.text : ''
  }
  return ''
}

function isSeqShadowed(seq, shadowedMap, replaceRanges) {
  if (seq === null) return null
  let bestIndex = Infinity
  let bestReason = null
  const compactAt = shadowedMap.get(seq)
  if (compactAt !== undefined) {
    bestIndex = compactAt
    bestReason = 'compact'
  }
  for (const range of replaceRanges) {
    if (range.index >= bestIndex) break
    if (seq >= range.startSeq && seq <= range.endSeq) {
      bestIndex = range.index
      bestReason = 'replace'
      break
    }
  }
  return bestReason
}

/**
 * Single O(N) backwards pass over session events to locate the last Hindsight
 * injection (plus its preceding full base if the latest was a delta) and check
 * whether a later compaction or surface replacement shadowed it.
 */
export function lastInjectionState(session, sourceKind) {
  const events = sessionEvents(session)
  const shadowedMap = new Map()
  const replaceRanges = []
  let latest = null

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'user/message' && event?.data?.source?.kind === sourceKind) {
      const seq = Number.isFinite(event.seq) ? event.seq : null
      const shadowed = isSeqShadowed(seq, shadowedMap, replaceRanges)
      const isDelta = eventText(event).includes(DELTA_MARKER)
      if (!latest) {
        latest = { seq, shadowed, isDelta }
        if (!isDelta) return latest
      } else if (!isDelta) {
        return { ...latest, baseSeq: seq, baseShadowed: shadowed }
      }
    }
    const shadowedSeqs = event?.data?.shadowedSeqs
    if (Array.isArray(shadowedSeqs)) {
      for (const s of shadowedSeqs) shadowedMap.set(s, index)
    }
    const op = event?.surfaceOp
    if (op && op.op === 'replace' && Number.isFinite(op.startSeq) && Number.isFinite(op.endSeq)) {
      replaceRanges.unshift({ index, startSeq: op.startSeq, endSeq: op.endSeq })
    }
  }
  return latest
}

/**
 * Wrap a recall as untrusted data without disarming this plugin's own
 * provenance markers.
 *
 * `escapeEnvelopeBoundaries` also neutralises `[global-pref]` so an untrusted
 * page cannot forge a cross-project block. Running it over the whole recall
 * would escape the block the lane just emitted too, which turns the share cap
 * below into a silent no-op on every deployment that runs with
 * `verifyReminder: true` (the shipped row). The block is trusted framing
 * produced inside this process; only the text outside it is untrusted.
 */
function escapeRecallBody(text) {
  const split = splitGlobalPreferenceBlock(text)
  if (!split) return escapeEnvelopeBoundaries(text)
  return `${split.prefix}${split.body}${escapeEnvelopeBoundaries(split.tail)}`
}

/**
 * Cap and govern one turn's Hindsight recall as the outermost `agent/pre-step`
 * listener.
 */
export function createGovernor(settings, stats, meter, { onBeforeStep, fetchRecall } = {}) {
  const sessions = new Map()

  // Record-only observability (MemoryView registry + MemoryDecisionTrace).
  // One of each per governor; disabled by `settings.decisionTrace === false` or
  // the HINDSIGHT_TUNER_DECISION_TRACE env kill switch. When enabled this never
  // changes a decision, a message, or a token count: it only observes values the
  // governance pipeline already computed.
  const traceEnabled = decisionTraceEnabled(settings)
  const viewRegistry = traceEnabled ? createViewRegistry({ limit: 200 }) : null
  const MAX_PROVISIONAL_ID_CACHE = 2048
  const provisionalIdCache = traceEnabled ? new Map() : null
  function cachedProvisionalFactId(line) {
    if (!provisionalIdCache) return provisionalFactId(line)
    if (typeof line !== 'string' || line.length === 0) return null
    const key = line.length > FACT_ID_SOURCE_CHARS ? line.slice(0, FACT_ID_SOURCE_CHARS) : line
    let id = provisionalIdCache.get(key)
    if (id !== undefined) return id
    id = provisionalFactId(key)
    provisionalIdCache.set(key, id)
    if (provisionalIdCache.size > MAX_PROVISIONAL_ID_CACHE) {
      provisionalIdCache.delete(provisionalIdCache.keys().next().value)
    }
    return id
  }
  const traceWriter = traceEnabled
    ? createDecisionTraceWriter({
        // v0.31 retention knob: absent/invalid falls back to the writer's own
        // 5-segment default, so every pre-existing settings object keeps the
        // exact v0.30 behaviour. The writer clamps to 1..10; validateSettings()
        // reports a bad configured value and apply() resets it before it lands
        // here.
        maxSegments: settings.decisionTraceSegments,
        onError(error) {
          try {
            record({ event: 'trace_failed', session: null, error: describeError(error) })
          } catch {
            // The journal is best effort; a failed trace write must not throw.
          }
        },
      })
    : null

  /** The previous view id for this session, or undefined when none is held. */
  function latestViewId(sessionId) {
    if (!viewRegistry) return undefined
    return viewRegistry.latest(sessionId)?.viewId
  }

  /**
   * Register exactly one MemoryView for a delivered turn.
   *
   * Never throws: observability is record-only, so a malformed registration is
   * journaled and the turn proceeds. `beforeText` is the pre-trim candidate text
   * (used only to derive omitted block ids).
   */
  function recordMemoryView({ sessionId, session, text, mode, baseViewId, beforeText, tokens, precomputedLines = null }) {
    if (!viewRegistry || !traceWriter || traceWriter.closed) return null
    try {
      const selectedFactIds = memoryFactIds(text, 256, { precomputedLines, hashLine: cachedProvisionalFactId })
      const cleanText = stripRuntimePrefixes(String(text ?? ''))
      const cleanBefore = beforeText ? stripRuntimePrefixes(String(beforeText)) : ''
      let omittedFactIds = []
      if (cleanBefore && cleanBefore !== cleanText) {
        const selectedSet = new Set(selectedFactIds)
        omittedFactIds = memoryFactIds(cleanBefore, 256, { hashLine: cachedProvisionalFactId })
          .filter((id) => !selectedSet.has(id))
      }
      const view = viewRegistry.next({
        snapshotId: `${sessionId}:snapshot:${session.snapshot ?? 0}`,
        sessionId,
        // No task identity exists in the pre-step payload yet; the session is the
        // closest stable work item, and storing the same value twice is honest.
        taskId: sessionId,
        policyVersion: POLICY_VERSION,
        sequence: session.turns,
        ...(baseViewId === undefined ? {} : { baseViewId }),
        selectedFactIds,
        omittedFactIds,
        invalidatedFactIds: [],
        renderedText: text,
        estimatedTokens: tokens,
        deliveryMode: mode,
      })
      record({
        event: 'memory_view',
        session: sessionId,
        viewId: view.viewId,
        mode,
        tokens: view.estimatedTokens,
        hash: view.contentHash.slice(0, 12),
        sequence: view.sequence,
      })
      return view
    } catch (error) {
      try {
        record({ event: 'memory_view_failed', session: sessionId, error: describeError(error) })
      } catch {
        // Journaling is best effort.
      }
      return null
    }
  }

  /**
   * Write exactly one decision trace for a governed turn.
   *
   * Propensity is always 1 and the policy is deterministic: the governor takes
   * one action with certainty, so counterfactual/off-policy estimation is not
   * possible from these traces until randomized assignment exists. The fixed
   * action list is still recorded so a learner can read the action space.
   */
  function recordTurnTrace({ sessionId, action, view, features, retrievalLatencyMs, injectedTokens }) {
    if (!traceWriter || traceWriter.closed) return false
    try {
      const trace = {
        traceId: randomUUID(),
        sessionId,
        contextFeatures: features,
        availableActions: [...DECISION_ACTIONS],
        selectedAction: action,
        propensity: 1,
        policyVersion: POLICY_VERSION,
        ...(view === null ? {} : { snapshotId: view.snapshotId, deliveredViewId: view.viewId }),
        retrievalLatencyMs: featureNumber(retrievalLatencyMs),
        injectedTokens: featureNumber(injectedTokens),
        // The plugin only observes the pre-step: task success is unknowable here.
        outcome: null,
        createdAt: new Date().toISOString(),
      }
      if (!traceWriter.record(trace)) {
        try {
          record({
            event: 'trace_invalid',
            session: sessionId,
            errors: (traceWriter.lastErrors ?? []).slice(0, 3),
          })
        } catch {
          // Journaling is best effort.
        }
        return false
      }
      record({
        event: 'memory_decision',
        traceId: trace.traceId,
        action,
        propensity: 1,
        session: sessionId,
        viewId: view === null ? null : view.viewId,
      })
      return true
    } catch (error) {
      try {
        record({ event: 'trace_failed', session: sessionId, error: describeError(error) })
      } catch {
        // Journaling is best effort.
      }
      return false
    }
  }

  /** Numeric-only turn features; order is fixed so traces are diffable. */
  function turnFeatures(values) {
    return {
      turn: featureNumber(values.turn),
      firstTurn: values.firstTurn ? 1 : 0,
      repetitionRatio: featureNumber(values.repetitionRatio),
      lastCapped: values.lastCapped ? 1 : 0,
      budgetTokens: featureNumber(values.budgetTokens),
      beforeTokens: featureNumber(values.beforeTokens),
      afterTokens: featureNumber(values.afterTokens),
      omittedBlocks: featureNumber(values.omittedBlocks),
      deltaTurns: featureNumber(values.deltaTurns),
      viewTrimmed: values.viewTrimmed ? 1 : 0,
      reentered: values.reentered ? 1 : 0,
    }
  }

  function sessionOf(sessionId) {
    let session = sessions.get(sessionId)
    if (!session) {
      session = {
        turns: 0,
        snapshot: 0,
        tokens: 0,
        last: 0,
        max: 0,
        lastRaw: '',
        lastInjectedText: '',
        lastSubstantiveSet: null,
        lastTrimmedSet: null,
        // Cumulative substantive/trimmed lines the model has actually
        // received in this session (base plus every delta). `lastInjectedText`
        // remains the latest delivered fragment for re-entry replay; these two
        // sets are the overlap/repeat baseline.
        seenSubstantiveSet: null,
        seenTrimmedSet: null,
        lastOmittedBlocks: 0,
        lastBaseText: '',
        lastCapped: false,
        cutCooldowns: 0,
        lastStepAt: 0,
        tier: null,
        scenario: null,
        capped: 0,
        dropped: 0,
        skipped: 0,
        trimmedTokens: 0,
        lastInjected: 0,
        injected: 0,
        reentered: 0,
        deltas: 0,
        deltaSaved: 0,
        seenIds: new Set(),
      }
      remember(sessions, sessionId, session)
    } else {
      remember(sessions, sessionId, session)
    }
    return session
  }

  function noteIds(session, messages) {
    for (const message of messages) {
      const id = message?.id
      if (typeof id !== 'string' || id.length === 0) continue
      session.seenIds.add(id)
      while (session.seenIds.size > MAX_SEEN_IDS) {
        session.seenIds.delete(session.seenIds.values().next().value)
      }
    }
  }

  function noteTurn(messages, sessionId) {
    const kinds = new Set()
    for (const message of messages) {
      const kind = message?.source?.kind
      if (typeof kind === 'string' && kind.startsWith('plugin:')) kinds.add(kind)
    }
    for (const kind of kinds) stats.sources[kind] = (stats.sources[kind] ?? 0) + 1
    if (kinds.size > 1) {
      stats.stackTurns += 1
      stats.lastStack = [...kinds].sort()
      record({ event: 'stack_turn', session: sessionId, kinds: [...kinds] })
    }
  }

  function extraBlocks(message) {
    return Array.isArray(message?.content) ? message.content.filter((block) => block?.type !== 'text') : []
  }

  function rebuild(message, text) {
    if (typeof message?.content === 'string') return { ...message, content: text }
    return { ...message, content: [{ type: 'text', text }, ...extraBlocks(message)] }
  }

  /** The recall body the re-entry rebuilds from (shadowed base when present). */
  function reentryPriorText(session, logState) {
    return logState?.baseShadowed && session.lastBaseText ? session.lastBaseText : session.lastInjectedText
  }

  /**
   * Rebuild the last recall the model actually saw, applying the next snapshot
   * declaration BEFORE trimming against `cap` so digit growth (`#9` -> `#10`)
   * can never push a re-entry over the hard ceiling.
   */
  function reentryText(session, logState, nextSnapshot) {
    const prior = reentryPriorText(session, logState)
    const withBanner = prior.startsWith(REENTRY_PREFIX) ? prior : `${REENTRY_PREFIX}${prior}`
    const text = withSnapshotHeader(withBanner, nextSnapshot)
    const cap = settings.maxInjectTokens
    if (cap && meter.measure(text) > cap) {
      const countFn = meter.fastCount ?? meter.count
      const hasEnvelope = text.endsWith(MEMORY_ENVELOPE_CLOSE) && leadingPrefix(text).includes(VERIFY_REMINDER)
      const body = hasEnvelope ? text.slice(0, -MEMORY_ENVELOPE_CLOSE.length) : text
      const minOffset = leadingPrefix(body).length
      const prefixTokens = minOffset > 0 ? countFn(body.slice(0, minOffset)) : 0
      const tryTrim = (markers, closeSuffix) => {
        const closeTokens = closeSuffix ? countFn(closeSuffix) : 0
        const inner = cap - closeTokens
        if (inner <= prefixTokens) return ''
        for (const marker of markers) {
          const cut = trimToBudget(body, inner, marker, countFn, { minOffset })
          if (!cut || cut.length <= minOffset) continue
          const joined = `${cut}${closeSuffix}`
          if (countFn(joined) <= cap) return joined
        }
        return ''
      }
      if (hasEnvelope) {
        const closed = tryTrim([REENTRY_MARKER, REENTRY_MARKER_MIN], MEMORY_ENVELOPE_CLOSE)
        if (closed) return closed
      }
      return tryTrim([REENTRY_MARKER, REENTRY_MARKER_MIN, ''], '')
    }
    return text
  }

  function reinject(decision, session, sessionId, logState, turn) {
    const nextSnapshot = (session.snapshot ?? 0) + 1
    const priorText = reentryPriorText(session, logState)
    const text = reentryText(session, logState, nextSnapshot)
    if (!text) return decision
    session.snapshot = nextSnapshot
    const tokens = meter.measure(text)
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: settings.sourceKind, form: 'recall' },
    }
    noteIds(session, [message])
    stats.reentered += 1
    stats.turns += 1
    stats.seen += 1
    stats.lastTurnTokens = tokens
    stats.maxTurnTokens = Math.max(stats.maxTurnTokens, tokens)
    session.reentered += 1
    session.turns += 1
    session.last = tokens
    session.lastInjected = tokens
    session.max = Math.max(session.max, tokens)
    session.tokens += tokens
    session.injected = (session.injected ?? 0) + tokens
    session.lastCapped = false
    session.cutCooldowns = 0
    session.lastOmittedBlocks = 0
    session.lastInjectedText = text.slice(0, RAW_MEMORY_LIMIT)
    session.lastSubstantiveSet = substantiveLines(stripRuntimePrefixes(session.lastInjectedText))
    session.lastTrimmedSet = trimmedLineSet(stripRuntimePrefixes(session.lastInjectedText))
    session.seenSubstantiveSet = new Set(session.lastSubstantiveSet)
    session.seenTrimmedSet = new Set(session.lastTrimmedSet)
    session.lastBaseText = text.slice(0, RAW_MEMORY_LIMIT)
    record({
      event: 'inject_reentered',
      session: sessionId,
      reason: (logState?.shadowed ?? logState?.baseShadowed) === 'compact' ? 'context-compacted' : 'surface-replaced',
      seq: logState?.seq ?? null,
      tokens,
    })
    // Record-only: the re-injected recall is a re-entry view whose base is the
    // view it rebuilds from (the last one this session delivered).
    const trimmed = text.includes(REENTRY_MARKER) || text.includes(REENTRY_MARKER_MIN)
    const view = recordMemoryView({
      sessionId,
      session,
      text,
      mode: 'reentry',
      baseViewId: latestViewId(sessionId),
      beforeText: priorText,
      tokens,
      precomputedLines: text.length <= RAW_MEMORY_LIMIT ? session.lastSubstantiveSet : null,
    })
    recordTurnTrace({
      sessionId,
      action: 'reentry',
      view,
      features: turnFeatures({
        turn: turn.index,
        firstTurn: turn.firstTurn,
        repetitionRatio: 0,
        lastCapped: turn.lastCapped,
        budgetTokens: settings.maxInjectTokens,
        // `count` (not `measure`): tracing must not add calibration samples to
        // the token-accounting stats it is supposed to observe only.
        beforeTokens: priorText ? meter.count(priorText) : 0,
        afterTokens: tokens,
        omittedBlocks: 0,
        deltaTurns: 0,
        viewTrimmed: trimmed,
        reentered: true,
      }),
      retrievalLatencyMs: 0,
      injectedTokens: tokens,
    })
    return { ...decision, messages: [...decision.messages, message] }
  }

  function collectCandidates(messages, session) {
    const candidates = []
    let measuredChars = 0
    let measuredTokens = 0
    messages.forEach((message, index) => {
      if (message?.source?.kind !== settings.sourceKind) return
      const text = textOf(message)
      if (!text) return
      const rawText = stripRuntimePrefixes(text)
      const tokens = meter.measure(text)
      const rawTokens = rawText === text ? tokens : meter.count(rawText)
      measuredChars += rawText.length
      measuredTokens += rawTokens
      candidates.push({
        index,
        message,
        text,
        rawText,
        tokens,
        hasEnvelope: text.endsWith(MEMORY_ENVELOPE_CLOSE) && leadingPrefix(text).includes(VERIFY_REMINDER),
        isNew: !session.seenIds.has(message.id),
      })
    })
    return { candidates, measuredChars, measuredTokens }
  }

  async function onPreStep(payload, next) {
    if (typeof onBeforeStep === 'function') onBeforeStep(payload)
    const decision = await next()
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    try {
      return await govern(payload, decision)
    } catch (error) {
      stats.prestepErrors += 1
      try {
        record({
          event: 'prestep_error',
          session: payload?.agent?.session?.header?.id ?? null,
          error: `${error?.name ?? 'Error'}: ${error?.message ?? error}`,
        })
      } catch {
        // The pass-through matters more than the journal line.
      }
      return decision
    }
  }

  async function govern(payload, inputDecision) {
    stats.preSteps += 1
    let decision = inputDecision

    const agentSession = payload?.agent?.session
    const sessionId = agentSession?.header?.id ?? 'unknown'
    const session = sessionOf(sessionId)
    const nowMs = Date.now()
    const idleMs = session.lastStepAt > 0 ? nowMs - session.lastStepAt : 0
    session.lastStepAt = nowMs
    if (idleMs >= IDLE_RESET_MS) {
      session.lastCapped = false
      session.cutCooldowns = 0
      record({ event: 'idle_reset', session: sessionId, idleMs })
    }
    // Turn context for the decision trace: captured before any state mutation so
    // the features describe the state the decision was actually made in.
    const turnIndex = session.turns
    const firstTurn = session.turns === 0
    const lastCapped = Boolean(session.lastCapped)
    let retrievalLatencyMs = 0
    const logState = lastInjectionState(agentSession, settings.sourceKind)
    const baseShadowed = logState?.baseShadowed ?? null
    const shadowed = logState?.shadowed ?? baseShadowed
    const hadInjection = Boolean(session.lastInjectedText)
    const turnQuery = resolveTurnQuery(decision.messages, agentSession)

    let { candidates, measuredChars, measuredTokens } = collectCandidates(decision.messages, session)

    // No external recall arrived. First check compaction re-entry; otherwise if
    // the standalone built-in memory lane is active and this is not a subagent
    // turn, pull recall directly before running the normal governor pipeline.
    if (candidates.length === 0) {
      if (hadInjection && shadowed) {
        noteTurn(decision.messages, sessionId)
        return reinject(decision, session, sessionId, logState, { index: turnIndex, firstTurn, lastCapped })
      }
      if (typeof fetchRecall === 'function' && agentSession?.header?.origin !== 'subagent' && !payload?.signal?.aborted) {
        const promptText = turnQuery.queryText
        if (promptText) {
          // Record-only: measure the built-in retrieval round trip. The fetch
          // itself, its arguments and its error semantics are unchanged.
          const fetchStartedAt = performance.now()
          const recalledText = await fetchRecall({
            cwd: agentSession?.header?.cwd,
            promptText,
            firstTurn: session.turns === 0,
          })
          retrievalLatencyMs = Math.max(0, Math.round((performance.now() - fetchStartedAt) * 1000) / 1000)
          if (typeof recalledText === 'string' && recalledText.trim()) {
            const injectedMessage = {
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: recalledText }],
              source: { kind: settings.sourceKind, form: 'recall' },
            }
            decision = { ...decision, messages: [...decision.messages, injectedMessage] }
            ;({ candidates, measuredChars, measuredTokens } = collectCandidates(decision.messages, session))
          }
        }
      }
    }

    noteTurn(decision.messages, sessionId)
    if (candidates.length === 0) {
      // No memory was injected at all: still exactly one trace, so the no-op
      // turns are visible to an offline evaluator instead of silently missing.
      recordTurnTrace({
        sessionId,
        action: 'none',
        view: null,
        features: turnFeatures({
          turn: turnIndex,
          firstTurn,
          repetitionRatio: 0,
          lastCapped,
          budgetTokens: settings.maxInjectTokens,
          beforeTokens: 0,
          afterTokens: 0,
          omittedBlocks: 0,
          deltaTurns: 0,
          viewTrimmed: false,
          reentered: false,
        }),
        retrievalLatencyMs,
        injectedTokens: 0,
      })
      return decision
    }

    stats.totalChars = (stats.totalChars ?? 0) + measuredChars
    stats.totalTokens = (stats.totalTokens ?? 0) + measuredTokens

    noteIds(session, candidates.map((candidate) => candidate.message))
    const fresh = candidates.filter((candidate) => candidate.isNew)

    const previousText = shadowed || !session.lastInjectedText ? '' : stripRuntimePrefixes(session.lastInjectedText)
    const previousLines = shadowed
      ? null
      : (session.seenSubstantiveSet
          ?? (previousText ? substantiveLines(previousText) : null))
    const previousTrimmed = shadowed
      ? null
      : (session.seenTrimmedSet
          ?? (previousText ? trimmedLineSet(previousText) : null))
    const freshText = fresh.map((candidate) => candidate.rawText).join('\n')
    const sameRecall = !hadOmittedContent(session)
      && Boolean(session.lastRaw)
      && Boolean(freshText)
      && freshText.slice(0, RAW_MEMORY_LIMIT) === session.lastRaw
    const repeatRatio = previousLines && freshText
      ? (sameRecall ? 1 : repetitionRatio(previousLines, freshText))
      : 0
    stats.lastRepeat = repeatRatio

    const edits = new Map()
    const removed = new Set()
    let suppressed = 0
    let suppressedTokens = 0
    let deltaTurns = 0
    let deltaBlocks = 0
    let deltaSavedTokens = 0
    if (
      settings.repeatPolicy === 'skip' && session.turns > 0 && previousLines && freshText
      && repeatRatio >= settings.repeatThreshold
    ) {
      if (sameRecall) {
        for (const candidate of fresh) {
          candidate.removed = true
          removed.add(candidate.index)
          suppressed += 1
          suppressedTokens += candidate.tokens
        }
      } else {
        for (const candidate of fresh) {
          const novel = subtractRepeated(previousTrimmed, candidate.rawText)
          if (!novel.text) {
            candidate.removed = true
            removed.add(candidate.index)
            suppressed += 1
            suppressedTokens += candidate.tokens
            continue
          }
          if (novel.omitted > 0) {
            const deltaText = `${novel.text}\n\n${DELTA_MARKER}`
            const deltaTokens = meter.measure(deltaText)
            deltaSavedTokens += Math.max(0, candidate.tokens - deltaTokens)
            const message = rebuild(candidate.message, deltaText)
            candidate.text = deltaText
            candidate.hasEnvelope = false
            candidate.tokens = deltaTokens
            candidate.message = message
            edits.set(candidate.index, message)
            deltaBlocks += novel.omitted
            deltaTurns += 1
          }
        }
      }
    }

    const survivors = candidates.filter((candidate) => !candidate.removed)
    if (survivors.length === 0) {
      stats.repeatSkips += 1
      stats.savedTokens += suppressedTokens
      session.skipped += 1
      record({ event: 'inject_skipped', session: sessionId, reason: 'repeat', ratio: repeatRatio, saved: suppressedTokens })
      const wanted = candidates.reduce((sum, candidate) => sum + candidate.tokens, 0)
      session.turns += 1
      session.last = wanted
      session.lastInjected = 0
      session.max = Math.max(session.max, wanted)
      session.tokens += wanted
      session.lastCapped = false
      stats.turns += 1
      stats.lastTurnTokens = wanted
      stats.maxTurnTokens = Math.max(stats.maxTurnTokens, wanted)
      stats.seen += candidates.length
      // Record-only: the repeat policy suppressed the whole recall. There is no
      // view (nothing was delivered) but the decision itself is trace-worthy.
      recordTurnTrace({
        sessionId,
        action: 'skip-repeat',
        view: null,
        features: turnFeatures({
          turn: turnIndex,
          firstTurn,
          repetitionRatio: repeatRatio,
          lastCapped,
          budgetTokens: settings.maxInjectTokens,
          beforeTokens: wanted,
          afterTokens: 0,
          omittedBlocks: 0,
          deltaTurns: 0,
          viewTrimmed: false,
          reentered: false,
        }),
        retrievalLatencyMs,
        injectedTokens: 0,
      })
      return { ...decision, messages: decision.messages.filter((_, index) => !removed.has(index)) }
    }
    if (suppressed > 0) {
      stats.repeatSkips += 1
      stats.savedTokens += suppressedTokens
      session.skipped += 1
      record({ event: 'inject_skipped', session: sessionId, reason: 'repeat', ratio: repeatRatio, saved: suppressedTokens })
    }
    if (deltaTurns > 0) {
      stats.deltas += 1
      stats.deltaSaved += deltaSavedTokens
      session.deltas += 1
      session.deltaSaved += deltaSavedTokens
      record({ event: 'inject_delta', session: sessionId, ratio: repeatRatio, blocks: deltaBlocks, saved: deltaSavedTokens })
    }

    const queryText = turnQuery.queryText
    const remind = Boolean(settings.verifyReminder)
    const snapshotTarget = survivors.find((candidate) => candidate.isNew) ?? null
    const modifiedSurvivors = new Set()
    let remindApplied = false
    let headerEscaped = false
    let snapshotApplied = false

    if (remind) {
      const freshSurvivors = survivors.filter((candidate) => candidate.isNew)
      const targets = freshSurvivors.length > 0 ? freshSurvivors : [survivors[0]]
      for (const target of targets) {
        if (!target.text.startsWith(VERIFY_REMINDER) && !target.text.startsWith(`${REENTRY_PREFIX}${VERIFY_REMINDER}`)) {
          target.text = `${VERIFY_REMINDER}${escapeRecallBody(target.text)}${MEMORY_ENVELOPE_CLOSE}`
          target.hasEnvelope = true
          modifiedSurvivors.add(target)
          remindApplied = true
        }
      }
    } else {
      for (const candidate of survivors) {
        if (!candidate.isNew) continue
        const safe = escapeSnapshotHeaders(candidate.text)
        if (safe !== candidate.text) {
          candidate.text = safe
          modifiedSurvivors.add(candidate)
          headerEscaped = true
        }
      }
    }

    if (snapshotTarget) {
      const nextSnapshot = (session.snapshot ?? 0) + 1
      const nextText = withSnapshotHeader(snapshotTarget.text, nextSnapshot)
      if (nextText !== snapshotTarget.text) {
        snapshotTarget.text = nextText
        modifiedSurvivors.add(snapshotTarget)
        session.snapshot = nextSnapshot
        snapshotApplied = true
      }
    }

    // Measure and rebuild each modified survivor once instead of re-measuring
    // twice when both envelope framing and snapshot numbering apply.
    for (const candidate of modifiedSurvivors) {
      candidate.tokens = meter.measure(candidate.text)
      candidate.message = rebuild(candidate.message, candidate.text)
      edits.set(candidate.index, candidate.message)
    }

    // `let` because the cross-project preference cap below can shrink a
    // candidate before the allocation math sees it.
    let total = survivors.reduce((sum, candidate) => sum + candidate.tokens, 0)
    const combined = survivors.map((candidate) => stripRuntimePrefixes(candidate.text)).join('\n')
    const cap = settings.maxInjectTokens

    let budget = cap
    let tier = null
    let after = total
    let dropped = 0
    let omittedBlocks = 0
    const finalTexts = new Map()

    if (cap && (settings.budgetPolicy === 'adaptive' || settings.budgetPolicy === 'scenario')) {
      if (settings.budgetPolicy === 'adaptive') {
        const reuseOverlap = deltaTurns === 0 && suppressed === 0 && fresh.length === candidates.length
        tier = chooseTier(settings.budgetTiers, session, combined, total, {
          shadowed,
          precomputedOverlap: reuseOverlap ? repeatRatio : null,
          precomputedSame: reuseOverlap ? sameRecall : null,
        })
      } else {
        const scenario = chooseScenario({
          firstTurn: session.turns === 0,
          step: payload?.step,
          shadowed,
          repetition: repeatRatio,
          lastCapped: session.lastCapped && (session.cutCooldowns ?? 0) === 0,
          promptText: queryText,
          overrides: settings.scenarioTiers,
        })
        tier = {
          name: scenario.tier,
          ceiling: settings.budgetTiers[scenario.tier],
          reason: scenario.reason,
          scenario: scenario.scenario,
          cooldown: scenario.scenario === 'after-cut',
        }
        session.scenario = scenario.scenario
        stats.scenarios[scenario.scenario] = (stats.scenarios[scenario.scenario] ?? 0) + 1
        stats.lastScenario = { ...scenario, at: new Date().toISOString() }
      }
      const { cooldown: _cooldown, ...publicTier } = tier
      budget = Math.min(cap, tier.ceiling)
      session.tier = tier.name
      stats.tiers[tier.name] = (stats.tiers[tier.name] ?? 0) + 1
      stats.lastTier = { ...publicTier, budget, requested: total }
      if (settings.budgetPolicy === 'scenario' && stats.lastScenario) stats.lastScenario.budget = budget
      record({
        event: 'tier_selected',
        session: sessionId,
        policy: settings.budgetPolicy,
        tier: tier.name,
        scenario: tier.scenario ?? null,
        ceiling: tier.ceiling,
        budget,
        requested: total,
        reason: tier.reason,
      })
    }

    // Cross-project preference share. The lane can only bound its recall
    // request; it does not know this turn's tier, so the share of the chosen
    // budget is enforced here, after the tier fixed `budget` and before
    // allocation spends it. This must also run when the whole turn fits the
    // hard ceiling — that is exactly the case where a 600-token block from a
    // shared bank silently replaces the project's own recall.
    const globalPrefMaxTokens = Number.isFinite(settings.globalBankMaxTokens) ? settings.globalBankMaxTokens : 600
    const globalPrefSharePct = Number.isFinite(settings.globalBankMaxSharePct) ? settings.globalBankMaxSharePct : 20
    const globalPrefAllowance = Math.max(
      60,
      budget > 0
        ? Math.min(globalPrefMaxTokens, Math.floor((budget * globalPrefSharePct) / 100))
        : globalPrefMaxTokens,
    )
    let globalPrefCaps = 0
    if (globalPrefAllowance > 0) {
      const countFn = meter.fastCount ?? meter.count
      for (const candidate of survivors) {
        // Only a fresh recall gets the block; a history copy was already
        // governed in the turn that delivered it.
        if (!candidate.isNew) continue
        if (!candidate.text.includes(GLOBAL_PREF_OPEN)) continue
        if (!splitGlobalPreferenceBlock(candidate.text)) continue
        const capped = capGlobalPreferenceBlock(candidate.text, globalPrefAllowance, countFn)
        if (!capped.capped) continue
        const message = rebuild(candidate.message, capped.text)
        candidate.text = capped.text
        candidate.tokens = countFn(capped.text)
        candidate.message = message
        edits.set(candidate.index, message)
        globalPrefCaps += 1
        const saved = Math.max(0, capped.before - capped.after)
        stats.globalPrefCapped = (stats.globalPrefCapped ?? 0) + 1
        stats.globalPrefSavedTokens = (stats.globalPrefSavedTokens ?? 0) + saved
        record({
          event: 'global_pref_capped',
          session: sessionId,
          allowed: globalPrefAllowance,
          before: capped.before,
          after: capped.after,
          share: globalPrefSharePct,
        })
      }
      if (globalPrefCaps > 0) {
        // Allocation must see the shrunken candidate, otherwise it would hand
        // the block a share it no longer occupies.
        total = survivors.reduce((sum, candidate) => sum + candidate.tokens, 0)
      }
    }

    if (budget && total > budget) {
      const weights = survivors.map((candidate) => 1 + queryRelevance(stripRuntimePrefixes(candidate.text), queryText))
      // Both selection policies need this turn's own text to score blocks
      // against; truncation does not.
      const viewPolicy = resolveViewPolicy(settings)
      const baseViewContext = viewPolicy === 'budgeted'
        || viewPolicy === 'utility'
        || viewPolicy === 'hierarchy'
        ? taskContextText(decision.messages, settings.sourceKind, settings.viewContextMessages)
        : ''
      const viewContext = turnQuery.continuation
        ? [turnQuery.prior.join('\n'), baseViewContext].filter(Boolean).join('\n')
        : baseViewContext
      // Normalize the utility scoring knobs here instead of trusting the bundle
      // row: a direct createGovernor() caller or an eval arm can pass a partial
      // or malformed weight object, and scoring must stay deterministic rather
      // than inherit NaN. The defaults are what config validation documents.
      const utilityWeights = viewPolicy === 'utility'
        ? normalizeUtilityWeights(settings.utilityWeights).weights
        : null
      const utilityAlpha = viewPolicy === 'utility'
        ? normalizeUtilityAlpha(settings.utilityAlpha).alpha
        : null
      const countFn = meter.fastCount ?? meter.count
      // A cross-project preference block is small and deliberate. The truncate
      // path reorders sections by query relevance before cutting the tail, so a
      // query-relevant project recall can push the block behind the cut and the
      // model never sees preferences the journal says were capped. Reserve the
      // block's capped slice before water-filling: project recall competes for
      // what is left, and the block is reassembled after the framing prefix.
      const prefPlans = new Map()
      for (const candidate of survivors) {
        if (!candidate.isNew) continue
        const split = splitGlobalPreferenceBlock(candidate.text)
        if (!split) continue
        const hasEnvelope = Boolean(candidate.hasEnvelope) && candidate.text.endsWith(MEMORY_ENVELOPE_CLOSE)
        const closeSuffix = hasEnvelope ? MEMORY_ENVELOPE_CLOSE : ''
        // A block that had a tail must be rejoined with a blank line: the
        // section selector can strip leading newlines, and without the reserved
        // separator token the reassembled text could both lose the block's
        // closing line (`[end global-pref]## …`) and exceed the share by one.
        const separator = split.tail ? 1 : 0
        prefPlans.set(candidate.index, {
          split,
          closeSuffix,
          bodyTokens: countFn(split.body),
          blockTokens: countFn(`${split.prefix}${split.body}${closeSuffix}`) + separator,
          originalTokens: candidate.tokens,
          workingText: `${split.prefix}${split.tail}`,
          workingTokens: countFn(`${split.prefix}${split.tail}`),
        })
      }
      const reservations = survivors.map((candidate) => prefPlans.get(candidate.index)?.blockTokens ?? 0)
      const reservedTotal = reservations.reduce((sum, value) => sum + value, 0)
      const allocations = reservedTotal > 0 && reservedTotal < budget
        ? (() => {
            const restTokens = survivors.map((candidate, index) => Math.max(0, candidate.tokens - reservations[index]))
            const rest = allocateBudget(restTokens, budget - reservedTotal, weights)
            return reservations.map((reserved, index) => reserved + rest[index])
          })()
        : allocateBudget(survivors.map((candidate) => candidate.tokens), budget, weights)
      after = 0
      survivors.forEach((candidate, position) => {
        const pref = prefPlans.get(candidate.index) ?? null
        const text = pref ? pref.workingText : candidate.text
        const tokens = pref ? pref.workingTokens : candidate.tokens
        const allotted = allocations[position] - (pref ? pref.bodyTokens : 0)
        if (tokens <= allotted) {
          const kept = pref
            ? `${leadingPrefix(text)}${pref.split.body}${text.slice(leadingPrefix(text).length)}`
            : text
          after += countFn(kept)
          finalTexts.set(candidate.index, kept)
          return
        }
        const hasEnvelope = pref ? pref.closeSuffix !== '' : Boolean(candidate.hasEnvelope)
        const baseText = hasEnvelope && text.endsWith(MEMORY_ENVELOPE_CLOSE)
          ? text.slice(0, -MEMORY_ENVELOPE_CLOSE.length)
          : text
        const prefix = leadingPrefix(baseText)
        const prefixTokens = prefix ? countFn(prefix) : 0
        const closeSuffix = hasEnvelope ? MEMORY_ENVELOPE_CLOSE : ''
        const closeTokens = closeSuffix ? countFn(closeSuffix) : 0
        let trimmed = ''
        if (
          allotted > prefixTokens
          && (viewPolicy === 'budgeted' || viewPolicy === 'utility' || viewPolicy === 'hierarchy')
        ) {
          const body = baseText.slice(prefix.length)
          // v0.26 utility and v0.72 hierarchy are drop-in alternatives to
          // budgetedView for this candidate's body. Envelope prefix/close
          // handling and the hard re-check below are shared, so the policies
          // differ only in which blocks are bought, never in framing.
          const makeView = (viewBudget) => {
            if (viewPolicy === 'utility') {
              return utilityView({
                text: body,
                contextText: viewContext,
                budget: viewBudget,
                count: countFn,
                weights: utilityWeights,
                alpha: utilityAlpha,
              })
            }
            if (viewPolicy === 'hierarchy') {
              return hierarchyView({
                text: body,
                contextText: viewContext,
                grain: classifyQueryGrain(turnQuery.grainText || queryText),
                budget: viewBudget,
                count: countFn,
                evidenceFloorPct: settings.hierarchyEvidenceFloorPct ?? 0,
                evidenceRank: settings.hierarchyEvidenceRank ?? 'overlap',
                evidenceNegation: settings.hierarchyEvidenceNegation === true,
                structureDetail: settings.hierarchyStructureDetail === 'full' ? 'full' : 'slim',
                slimSummaryTokens: settings.hierarchySummaryTokens ?? 40,
              })
            }
            return budgetedView({
              text: body,
              contextText: viewContext,
              budget: viewBudget,
              count: countFn,
            })
          }
          const runView = (suffix, suffixTokens) => {
            const bodyBudget = allotted - prefixTokens - suffixTokens
            if (bodyBudget <= 0) return null
            let view = makeView(bodyBudget)
            if (view && (prefix || suffix)) {
              const over = countFn(`${prefix}${view.text}${suffix}`) - allotted
              if (over > 0) {
                view = bodyBudget - over > 0 ? makeView(bodyBudget - over) : null
                if (view && countFn(`${prefix}${view.text}${suffix}`) > allotted) view = null
              }
            }
            return view ? { view, text: `${prefix}${view.text}${suffix}` } : null
          }
          const picked = (closeSuffix ? runView(closeSuffix, closeTokens) : null) ?? runView('', 0)
          if (picked) {
            const { view } = picked
            trimmed = picked.text
            stats.viewTurns += 1
            stats.viewKept += view.kept
            stats.viewOmitted += view.omitted
            omittedBlocks += view.omitted
            record({
              event: 'inject_view',
              session: sessionId,
              // The budgeted event keeps its pre-v0.26 shape byte-for-byte; the
              // utility policy adds the parameters its ranking used so a
              // transcript can be attributed to an arm without the config file.
              ...(viewPolicy === 'utility'
                ? {
                    policy: 'utility',
                    weights: view.weights,
                    alpha: view.alpha,
                    policyVersion: view.policyVersion,
                  }
                : {}),
              ...(viewPolicy === 'hierarchy'
                ? {
                    policy: 'hierarchy',
                    grain: view.grain,
                    componentWeights: view.componentWeights,
                    policyVersion: view.policyVersion,
                    reasons: view.reasons,
                    evidence: view.evidence,
                    hits: view.hits,
                    directHits: view.directHits,
                    ...(settings.viewPolicy === 'hierarchy' ? {} : { inferred: true }),
                  }
                : {}),
              blocks: view.blocks,
              kept: view.kept,
              omitted: view.omitted,
              tokens: meter.count(trimmed),
              sources: view.sources,
              verificationNeeded: Boolean(view.verificationNeeded),
            })
          }
        }
        const fallbackBase = viewPolicy === 'hierarchy' ? stripEvidenceScoreMarkers(baseText) : baseText
        if (!trimmed && allotted > 0) {
          // `allotted` is the message's share of the turn budget, not what is
          // actually delivered: the trim can stop at a structure boundary well
          // before it, and a section selection can keep only the fitting
          // sections. Say "fit a share" so the marker never claims the share was
          // filled, and keep "cut from" (tests and the README pin that phrase).
          const markerTotal = pref ? pref.originalTokens : candidate.tokens
          const baseMarker = `\n\n…[dsh-hindsight-tuner: cut from ~${markerTotal} tokens to fit a ~${allotted}-token share. Ask Hindsight for the full recall explicitly, or raise maxInjectTokens.]`
          const baseMarkerTokens = countFn(baseMarker)
          const trimWithEnvelope = (suffix, suffixTokens) => {
            const innerBudget = allotted - suffixTokens
            if (innerBudget <= prefixTokens) return ''
            const fit = (content) => {
              if (!content || content.length <= prefix.length) return ''
              const joined = `${content}${suffix}`
              return countFn(joined) <= allotted ? joined : ''
            }
            const selectionCap = Math.max(0, innerBudget - baseMarkerTokens)
            const selection = selectionCap > prefixTokens
              ? selectSectionsByQuery(fallbackBase, queryText, { maxTokens: selectionCap, count: countFn })
              : selectSectionsByQuery(fallbackBase, queryText)
            if (selection.selected) {
              const keptBody = selection.text.replace(/\s+$/, '')
              const pointer1 = buildRecoverableMarker(baseMarker, { extraDropped: selection.dropped })('')
              const withPointer1 = fit(`${keptBody}${pointer1}`)
              if (withPointer1) return withPointer1
              const pointerCap = innerBudget - countFn(pointer1)
              if (pointerCap > prefixTokens) {
                const selection2 = selectSectionsByQuery(fallbackBase, queryText, { maxTokens: pointerCap, count: countFn })
                if (selection2.selected) {
                  const pointer2 = buildRecoverableMarker(baseMarker, { extraDropped: selection2.dropped })('')
                  const withPointer2 = fit(`${selection2.text.replace(/\s+$/, '')}${pointer2}`)
                  if (withPointer2) return withPointer2
                }
              }
              const withBase = fit(`${keptBody}${baseMarker}`)
              if (withBase) return withBase
            }
            const ordered = selection.selected ? (selection.reordered ?? selectSectionsByQuery(fallbackBase, queryText).text) : selection.text
            const marker = buildRecoverableMarker(baseMarker)
            for (const activeMarker of [marker, baseMarker]) {
              const cut = trimToBudget(ordered, innerBudget, activeMarker, countFn, { minOffset: prefix.length })
              if (!cut) continue
              const joined = fit(cut)
              if (joined) return joined
              if (suffix) {
                const over = countFn(`${cut}${suffix}`) - allotted
                if (over > 0 && innerBudget - over > prefixTokens) {
                  const tighter = fit(trimToBudget(ordered, innerBudget - over, activeMarker, countFn, { minOffset: prefix.length }))
                  if (tighter) return tighter
                }
              }
            }
            return ''
          }
          trimmed = (closeSuffix ? trimWithEnvelope(closeSuffix, closeTokens) : '') || trimWithEnvelope('', 0)
        }
        if (!trimmed) {
          // The working text (framing + native recall) did not fit, but the
          // reserved preference slice is still a complete, capped block: keep it
          // rather than dropping the whole candidate.
          if (pref && allocations[position] >= pref.blockTokens) {
            const kept = `${pref.split.prefix}${pref.split.body}${pref.closeSuffix}`
            after += meter.count(kept)
            finalTexts.set(candidate.index, kept)
            return
          }
          removed.add(candidate.index)
          dropped += 1
          return
        }
        const withPref = pref
          ? (() => {
              const prefix = leadingPrefix(trimmed)
              const rest = trimmed.slice(prefix.length)
              const separated = rest && !rest.startsWith('\n') ? `\n${rest}` : rest
              return `${prefix}${pref.split.body}${separated}`
            })()
          : trimmed
        const message = rebuild(candidate.message, withPref)
        edits.set(candidate.index, message)
        finalTexts.set(candidate.index, withPref)
        after += meter.count(withPref)
      })
      stats.capped += 1
      stats.dropped += dropped
      stats.trimmedTokens += Math.max(0, total - after)
      session.capped += 1
      session.dropped += dropped
      session.trimmedTokens += Math.max(0, total - after)
      stats.last = { before: total, after, at: new Date().toISOString() }
      record({ event: 'inject_capped', session: sessionId, before: total, after, dropped, mode: meter.mode })
    } else {
      for (const candidate of survivors) finalTexts.set(candidate.index, candidate.text)
    }

    const cappedThisTurn = Boolean(budget && total > budget)
    // Strip per message. A payload that fits keeps its original message, so a
    // removed marker has to force a rewrite of that one message.
    let markersStripped = false
    for (const candidate of survivors) {
      if (removed.has(candidate.index)) continue
      const current = finalTexts.get(candidate.index) ?? candidate.text
      const clean = stripInternalMarkers(current)
      if (clean === current) continue
      markersStripped = true
      finalTexts.set(candidate.index, clean)
      edits.set(candidate.index, rebuild(candidate.message, clean))
    }
    const deliveredText = survivors
      .filter((candidate) => !removed.has(candidate.index))
      .map((candidate) => finalTexts.get(candidate.index) ?? candidate.text)
      .join('\n')

    session.turns += 1
    session.last = total
    session.lastInjected = after
    session.max = Math.max(session.max, total)
    session.tokens += total
    session.injected = (session.injected ?? 0) + after
    session.lastCapped = cappedThisTurn
    session.lastOmittedBlocks = omittedBlocks
    session.cutCooldowns = tier?.cooldown ? 1 : 0
    if (after > 0) {
      session.lastRaw = (fresh.length > 0 ? fresh : candidates)
        .map((candidate) => candidate.rawText)
        .join('\n')
        .slice(0, RAW_MEMORY_LIMIT)
      if (deliveredText) {
        const deliveredClean = stripRuntimePrefixes(deliveredText)
        const deliveredSubstantive = substantiveLines(deliveredClean)
        const deliveredTrimmed = trimmedLineSet(deliveredClean)
        if (deltaTurns > 0) {
          // Keep the whole memory the model has seen: the earlier base/deltas
          // plus this turn's novel blocks. Without this, the next turn would
          // compare against only the last delta and re-inject the base.
          const knownSubstantive = session.seenSubstantiveSet instanceof Set
            ? session.seenSubstantiveSet
            : new Set(previousText ? substantiveLines(previousText) : [])
          const knownTrimmed = session.seenTrimmedSet instanceof Set
            ? session.seenTrimmedSet
            : new Set(previousText ? trimmedLineSet(previousText) : [])
          for (const line of deliveredSubstantive) knownSubstantive.add(line)
          for (const line of deliveredTrimmed) knownTrimmed.add(line)
          session.seenSubstantiveSet = knownSubstantive
          session.seenTrimmedSet = knownTrimmed
        } else {
          session.seenSubstantiveSet = deliveredSubstantive
          session.seenTrimmedSet = deliveredTrimmed
        }
        session.lastInjectedText = deliveredText.slice(0, RAW_MEMORY_LIMIT)
        session.lastSubstantiveSet = deliveredSubstantive
        session.lastTrimmedSet = deliveredTrimmed
        if (deltaTurns === 0) session.lastBaseText = deliveredText.slice(0, RAW_MEMORY_LIMIT)
      }
    }
    stats.turns += 1
    stats.lastTurnTokens = total
    stats.maxTurnTokens = Math.max(stats.maxTurnTokens, total)
    stats.seen += candidates.length

    // Record-only observability runs after every existing journal event and
    // before the return, so it can never change an earlier event or the text.
    const deliveredSomething = deliveredText.length > 0
    const deliveryMode = deltaTurns > 0 ? 'delta' : 'full'
    const view = deliveredSomething
      ? recordMemoryView({
          sessionId,
          session,
          text: deliveredText,
          mode: deliveryMode,
          baseViewId: deliveryMode === 'delta' ? latestViewId(sessionId) : undefined,
          beforeText: survivors.map((candidate) => candidate.rawText).join('\n'),
          tokens: after,
          precomputedLines: after > 0 && deliveredText.length <= RAW_MEMORY_LIMIT ? session.lastSubstantiveSet : null,
        })
      : null
    const action = !deliveredSomething
      ? 'none'
      : deltaTurns > 0
        ? 'inject-delta'
        : omittedBlocks > 0
          ? 'inject-view'
          : 'inject-full'
    recordTurnTrace({
      sessionId,
      action,
      view,
      features: turnFeatures({
        turn: turnIndex,
        firstTurn,
        repetitionRatio: repeatRatio,
        lastCapped,
        budgetTokens: budget,
        beforeTokens: total,
        afterTokens: after,
        omittedBlocks,
        deltaTurns,
        viewTrimmed: cappedThisTurn || omittedBlocks > 0,
        reentered: false,
      }),
      retrievalLatencyMs,
      injectedTokens: deliveredSomething ? after : 0,
    })

    if (cappedThisTurn || remindApplied || snapshotApplied || headerEscaped || suppressed > 0 || deltaTurns > 0 || globalPrefCaps > 0 || markersStripped) {
      const rewritten = decision.messages.slice()
      for (const [index, message] of edits) rewritten[index] = message
      return { ...decision, messages: rewritten.filter((_, index) => !removed.has(index)) }
    }
    return decision
  }

  return {
    onPreStep,
    session: (sessionId) => sessions.get(sessionId) ?? null,
    // Test/diagnostic seams: null when decision tracing is disabled. The registry
    // is in-memory only; the writer is flushed on dispose.
    views: () => viewRegistry,
    traceWriter: () => traceWriter,
    dispose: () => {
      sessions.clear()
      provisionalIdCache?.clear()
      try {
        viewRegistry?.clear()
      } catch {
        // Clearing an in-memory registry cannot fail meaningfully.
      }
      try {
        traceWriter?.close()
      } catch {
        // Trace flushing is best effort; dispose must never throw.
      }
    },
  }
}

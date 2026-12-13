/**
 * Utility Context Compiler (v0.26.0, roadmap PR-11).
 *
 * Prefix truncation and `budgetedView` answer two different questions ("what
 * fell off the tail?" and "which blocks mention this turn's words?"). Neither
 * makes the trade-off it is spending the token ceiling on explicit, so an
 * experiment cannot attribute a cost or success delta to a policy. This module
 * is a *ranked* alternative: every recalled block gets transparent features,
 * a utility number, and a size-normalized priority, and the budget buys the
 * highest-priority blocks instead of whatever happens to be first or most
 * lexically similar.
 *
 * The scoring is deliberately observable-first and cannot be better than its
 * inputs:
 *
 *   U = wr*relevance + we*evidence + wf*freshness + wh*historical
 *       - wd*redundancy - wk*risk
 *   priority = U / max(1, tokens)^alpha
 *
 * - `relevance` is lexical overlap with the current turn (`createMatcher`),
 *   exactly the signal `budgetedView` already uses.
 * - `evidence` is 1 when a block names a commit/page/path anchor, 0 otherwise.
 * - `freshness` and `historical` are **reserved and always 0**. Recall payloads
 *   carry no page/commit metadata, so a nonzero value here would be invented
 *   rather than measured; the weights exist so a future lane that supplies
 *   metadata can turn them on without changing the policy shape.
 * - `redundancy` is the maximum line-overlap ratio against blocks already
 *   selected, so a near-duplicate paragraph is priced down instead of paid for
 *   twice.
 * - `risk` is 1 for an unanchored failure lesson ("this failed before", no
 *   commit/page/path). WikiTrace measured memory-induced degradation falling
 *   from 6.5% to 4.5% when evidence chains were required; a confidently worded
 *   unsourced lesson is exactly the block that should lose the last token.
 *
 * Selection is greedy by priority: a block is skipped when its priority is not
 * positive or when it (plus the parent headings it needs to make sense) does
 * not fit. The budget is never filled for its own sake — an unrelated recall
 * with no matching terms scores zero and is left out even when there is room.
 * Kept blocks are rendered in original document order (a stable prefix is
 * cheaper for the host's prompt cache), parent headings are mounted above a
 * selected child, and the same footer/source/verify notes as the budgeted view
 * make the decision auditable in the injected text. A final hard re-check
 * includes the footer and drops the lowest-priority block until the result
 * really fits the ceiling.
 *
 * Nothing here talks to Hindsight, reads the filesystem, or mutates inputs; the
 * caller passes the turn's non-memory text and a token counter, so the policy
 * is testable alone and an eval arm can pin `alpha`/weights through config.
 */
import { createRedundancyTracker, estimateTokens, splitBlocks } from '../tokens.js'
import {
  annotateHeadings,
  createMatcher,
  evidenceHints,
  needsEvidenceVerification,
  pruneBareHeadings,
  renderBlocks,
} from '../view.js'

/** Schema id recorded with every utility view (journal and return value). */
export const UTILITY_VIEW_VERSION = 'dsh-hindsight-tuner/utility-view@1'

/**
 * Accepted `viewPolicy` values after v0.26.
 *
 * `lib/view.js#VIEW_POLICIES` still lists the pre-v0.26 pair because that module
 * implements only the truncate/budgeted behaviour; the utility compiler lives
 * here. Keeping both spellings separate avoids changing an export that earlier
 * releases pinned while still giving validation one authoritative enum.
 */
export const VIEW_POLICY_VALUES = Object.freeze(['truncate', 'budgeted', 'utility', 'hierarchy'])

/**
 * Which compiler trims an over-budget recall.
 *
 * An explicit budgeted, utility, or hierarchy choice wins. The default
 * truncate stays truncate, except when this turn's retrieval policy is already
 * hierarchy: the payload is a tree, so the tree compiler is the matching trim.
 * Setting `viewPolicy: truncate` together with hierarchy retrieval still uses
 * the tree compiler. Budgeted and utility are the opt-outs.
 *
 * @param {object} [settings]
 * @returns {'truncate'|'budgeted'|'utility'|'hierarchy'}
 */
export function resolveViewPolicy(settings = {}) {
  const configured = typeof settings?.viewPolicy === 'string' && VIEW_POLICY_VALUES.includes(settings.viewPolicy)
    ? settings.viewPolicy
    : 'truncate'
  if (configured !== 'truncate') return configured
  const retrieval = typeof settings?.retrievalPolicy === 'string' ? settings.retrievalPolicy.trim().toLowerCase() : ''
  return retrieval === 'hierarchy' ? 'hierarchy' : configured
}

/**
 * Default weights. Relevance dominates because it is the only *measured*
 * task signal; evidence is a cheap trust prior; redundancy and risk are
 * penalties. Freshness/historical are 0 until the lane can supply metadata.
 */
export const DEFAULT_UTILITY_WEIGHTS = Object.freeze({
  relevance: 1.0,
  evidence: 0.5,
  freshness: 0,
  historical: 0,
  redundancy: 0.35,
  risk: 0.25,
})

/**
 * Priority exponent. `1` spends the budget proportionally to utility per
 * token; `0` ignores size (one excellent block can win the whole allotment).
 * 0.75 is a starting point, not a validated value: it must be ablated with A/B
 * arms before the policy is recommended, which is why it is a config key.
 */
export const DEFAULT_UTILITY_ALPHA = 0.75

/** Blocks whose priority is at or below this are never injected. */
export const DEFAULT_UTILITY_MIN_PRIORITY = 0

/** The six feature names a weight object must key. Order is the footer/report order. */
export const UTILITY_WEIGHT_KEYS = Object.freeze([
  'relevance',
  'evidence',
  'freshness',
  'historical',
  'redundancy',
  'risk',
])

/** Inclusive bounds shared by the normalizers, validation and the README table. */
export const UTILITY_LIMITS = Object.freeze({
  weights: Object.freeze({ min: 0, max: 5 }),
  alpha: Object.freeze({ min: 0.1, max: 2 }),
  minPriority: Object.freeze({ min: 0, max: 1 }),
})

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Clamp and report a utility weight object.
 *
 * Missing keys fall back to the defaults (a bundle row or eval arm may pin only
 * the one weight it is ablating) and unknown keys are reported instead of being
 * silently honoured: a typo'd weight must surface in `validateSettings` rather
 * than quietly leave a feature at its default. Invalid values keep the default
 * and are reported; out-of-range finite values are clamped to the documented
 * bounds so the runtime never scores with an extreme unvetted weight.
 *
 * @param {unknown} input configured weight object (or anything)
 * @returns {{weights: Readonly<Record<string, number>>, issues: Array<{field: string, value: unknown, message: string}>}}
 */
export function normalizeUtilityWeights(input) {
  const weights = { ...DEFAULT_UTILITY_WEIGHTS }
  const issues = []
  if (input === undefined || input === null) return { weights: Object.freeze(weights), issues }
  if (!isPlainObject(input)) {
    issues.push({
      field: 'utilityWeights',
      value: input,
      message: `expected an object with the weights ${UTILITY_WEIGHT_KEYS.join(', ')} (each a finite number ${UTILITY_LIMITS.weights.min}..${UTILITY_LIMITS.weights.max})`,
    })
    return { weights: Object.freeze(weights), issues }
  }
  for (const [key, value] of Object.entries(input)) {
    if (!UTILITY_WEIGHT_KEYS.includes(key)) {
      issues.push({
        field: 'utilityWeights',
        value,
        message: `unknown weight "${key}"; expected one of ${UTILITY_WEIGHT_KEYS.join(', ')}`,
      })
      continue
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push({
        field: 'utilityWeights',
        value,
        message: `expected a finite number ${UTILITY_LIMITS.weights.min}..${UTILITY_LIMITS.weights.max} for "${key}"`,
      })
      continue
    }
    const bounded = clamp(value, UTILITY_LIMITS.weights.min, UTILITY_LIMITS.weights.max)
    if (bounded !== value) {
      issues.push({
        field: 'utilityWeights',
        value,
        message: `"${key}" is outside ${UTILITY_LIMITS.weights.min}..${UTILITY_LIMITS.weights.max}; using ${bounded}`,
      })
    }
    weights[key] = bounded
  }
  return { weights: Object.freeze(weights), issues }
}

/**
 * Clamp and report the priority exponent.
 *
 * Alpha is a power, so a zero/negative value would make priority explode and a
 * missing value would silently disable the size normalization; the documented
 * 0.1..2 window is enforced here and mirrored by config validation.
 *
 * @param {unknown} value configured alpha
 * @returns {{alpha: number, issues: Array<{field: string, value: unknown, message: string}>}}
 */
export function normalizeUtilityAlpha(value) {
  const issues = []
  if (value === undefined || value === null) return { alpha: DEFAULT_UTILITY_ALPHA, issues }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issues.push({
      field: 'utilityAlpha',
      value,
      message: `expected a number ${UTILITY_LIMITS.alpha.min}..${UTILITY_LIMITS.alpha.max}`,
    })
    return { alpha: DEFAULT_UTILITY_ALPHA, issues }
  }
  const alpha = clamp(value, UTILITY_LIMITS.alpha.min, UTILITY_LIMITS.alpha.max)
  if (alpha !== value) {
    issues.push({
      field: 'utilityAlpha',
      value,
      message: `expected a number ${UTILITY_LIMITS.alpha.min}..${UTILITY_LIMITS.alpha.max}; using ${alpha}`,
    })
  }
  return { alpha, issues }
}

/** `U` from the module header; penalties are subtracted, not clamped per term. */
function utilityOf(features, weights) {
  return weights.relevance * features.relevance
    + weights.evidence * features.evidence
    + weights.freshness * features.freshness
    + weights.historical * features.historical
    - weights.redundancy * features.redundancy
    - weights.risk * features.risk
}

/** Size-normalized priority: the utility a token of this block buys. */
function priorityOf(utility, tokens, alpha) {
  return utility / Math.pow(Math.max(1, tokens), alpha)
}

function staticFeatures(block, tokens, matcher, hints = evidenceHints(block)) {
  return {
    relevance: matcher(block, tokens > 0 ? tokens : undefined),
    evidence: hints.length > 0 ? 1 : 0,
    freshness: 0,
    historical: 0,
    redundancy: 0,
    risk: hints.length === 0 && needsEvidenceVerification(block, hints) ? 1 : 0,
  }
}

/** Ancestors of `entry` from the nearest heading up to the root, topmost first. */
function ancestorChain(entries, entry) {
  const chain = []
  const seen = new Set()
  let cursor = entry.parentHeadingIdx
  while (cursor != null && !seen.has(cursor)) {
    seen.add(cursor)
    const parent = entries[cursor]
    if (!parent) break
    chain.unshift(parent)
    cursor = parent.parentHeadingIdx
  }
  return chain
}

/**
 * Greedy priority selection.
 *
 * The loop is bounded by the number of entries (every pass either selects or
 * skips one), so the extra cost over `budgetedView` is at most O(blocks^2) line
 * comparisons on an opt-in path. A candidate that does not fit is skipped and
 * the next-best is considered: a large relevant paragraph must not block a
 * small relevant one. The loop stops when the best remaining priority is not
 * positive, which is the "never fill the budget for its own sake" rule.
 *
 * @param {object} options
 * @param {Array<object>} options.entries annotated entries in document order
 * @param {Record<string, number>} options.weights normalized weights
 * @param {number} options.alpha normalized priority exponent
 * @param {number} options.budget token ceiling for selected blocks (footer not counted)
 * @param {number} options.minPriority priority floor
 * @param {boolean} [options.mount] mount parent headings (default true)
 * @returns {{selected: Array<object>, selectedSet: Set<number>, assigned: Map<number, object>, used: number}}
 */
function greedySelect({ entries, weights, alpha, budget, minPriority, mount = true }) {
  const selected = []
  const selectedSet = new Set()
  const assigned = new Map()
  const count = entries.length
  const tracker = createRedundancyTracker(entries, (entry) => entry.block)
  const denoms = new Float64Array(count)
  const cachedUtility = new Float64Array(count)
  const cachedPriority = new Float64Array(count)
  const inactive = new Uint8Array(count)
  for (let i = 0; i < count; i += 1) {
    const entry = entries[i]
    denoms[i] = Math.pow(Math.max(1, entry.tokens), alpha)
    cachedUtility[i] = utilityOf(entry.features, weights)
    cachedPriority[i] = cachedUtility[i] / denoms[i]
    // A bare heading names content that was not paid for; it is mounted above
    // a selected child, never selected on its own.
    if (entry.heading?.bare) inactive[i] = 1
  }
  let used = 0
  for (;;) {
    let bestIdx = -1
    let bestPriority = -Infinity
    for (let i = 0; i < count; i += 1) {
      if (inactive[i]) continue
      const priority = cachedPriority[i]
      if (
        bestIdx === -1
        || priority > bestPriority
        || (priority === bestPriority && entries[i].index < entries[bestIdx].index)
      ) {
        bestIdx = i
        bestPriority = priority
      }
    }
    if (bestIdx === -1 || bestPriority <= minPriority) break
    const bestEntry = entries[bestIdx]
    const needed = mount
      ? ancestorChain(entries, bestEntry).filter((parent) => !selectedSet.has(parent.index))
      : []
    const cost = bestEntry.tokens + needed.reduce((sum, parent) => sum + parent.tokens, 0)
    if (used + cost > budget) {
      inactive[bestIdx] = 1
      continue
    }
    const bestRedundancy = tracker.redundancy[bestIdx]
    const bestUtility = cachedUtility[bestIdx]
    used += cost
    for (const parent of needed) {
      selectedSet.add(parent.index)
      if (entries[parent.index] === parent) inactive[parent.index] = 1
    }
    selectedSet.add(bestEntry.index)
    inactive[bestIdx] = 1
    selected.push(bestEntry)
    assigned.set(bestEntry.index, {
      features: { ...bestEntry.features, redundancy: bestRedundancy },
      utility: bestUtility,
      priority: bestPriority,
    })
    tracker.select(bestIdx, (idx, nextRedundancy) => {
      const utility = utilityOf({ ...entries[idx].features, redundancy: nextRedundancy }, weights)
      cachedUtility[idx] = utility
      cachedPriority[idx] = utility / denoms[idx]
    })
  }
  return { selected, selectedSet, assigned, used, redundancy: tracker.redundancy }
}

/** Kept entries: the selected blocks plus the parent headings that mount them. */
function keptFromSelection(entries, selected) {
  const chosen = new Set()
  for (const entry of selected) {
    chosen.add(entry.index)
    for (const parent of ancestorChain(entries, entry)) chosen.add(parent.index)
  }
  return pruneBareHeadings(entries.filter((entry) => chosen.has(entry.index)))
}

/** Evidence hints of kept entries, deduped and bounded like the budgeted view. */
function collectSources(kept) {
  return [...new Set(kept.flatMap((entry) => entry.evidence ?? evidenceHints(entry.block)))].slice(0, 6)
}

/**
 * Footer: what was kept, out of what, and with which policy values.
 *
 * The emitted text is the decision record a reader can act on: it names the
 * policy version implicitly via the "utility view" wording, the ablating
 * parameters (alpha/weights) so two arms are distinguishable in a transcript,
 * the source anchors found in kept blocks, and a verify note for any unanchored
 * failure lesson that made it in.
 */
function footerText({ kept, totalBlocks, totalTokens, weights, alpha }) {
  const sources = collectSources(kept)
  const sourceNote = sources.length > 0 ? `\nSources: ${sources.join('; ')}` : ''
  const verifyNote = kept.some((entry) => entry.needsVerify)
    ? '\nVerify: an unanchored failure lesson is included — check current code/tests before acting.'
    : ''
  const keptTokens = kept.reduce((sum, entry) => sum + entry.tokens, 0)
  const weightText = UTILITY_WEIGHT_KEYS.map((key) => `${key}: ${weights[key]}`).join(', ')
  return `\n\n…[dsh-hindsight-tuner: utility view kept ${kept.length} of ${totalBlocks} blocks (~${keptTokens} of ~${totalTokens} tokens; alpha ${alpha}; weights {${weightText}}).${sourceNote}${verifyNote} Ask Hindsight for the full recall explicitly if you need the rest.]`
}

/**
 * Compile a recall into a utility-ranked view.
 *
 * @param {object} options
 * @param {string} options.text raw recall text
 * @param {string} [options.contextText] this turn's non-memory messages
 * @param {number} options.budget token ceiling for the rendered result
 * @param {(text: string) => number} [options.count] token counter
 * @param {object} [options.weights] utility weights (missing/invalid values fall back)
 * @param {number} [options.alpha] priority exponent
 * @param {number} [options.minPriority] priority floor (default 0)
 * @returns {{
 *   text: string,
 *   blocks: number,
 *   kept: number,
 *   omitted: number,
 *   tokens: number,
 *   sources: string[],
 *   verificationNeeded: boolean,
 *   weights: Record<string, number>,
 *   alpha: number,
 *   policyVersion: string,
 * } | null}
 *   null when the input is not a selection problem (fewer than 2 blocks), when
 *   nothing scores positive, or when nothing fits even after the footer; the
 *   caller then falls back to ordinary truncation.
 */
export function utilityView({
  text,
  contextText = '',
  budget,
  count = estimateTokens,
  weights = DEFAULT_UTILITY_WEIGHTS,
  alpha = DEFAULT_UTILITY_ALPHA,
  minPriority = DEFAULT_UTILITY_MIN_PRIORITY,
} = {}) {
  if (!Number.isFinite(budget) || budget <= 0) return null
  const blocks = splitBlocks(String(text ?? ''))
  if (blocks.length <= 1) return null
  const { weights: normalizedWeights } = normalizeUtilityWeights(weights)
  const { alpha: normalizedAlpha } = normalizeUtilityAlpha(alpha)
  const floor = Number.isFinite(minPriority)
    ? clamp(minPriority, UTILITY_LIMITS.minPriority.min, UTILITY_LIMITS.minPriority.max)
    : DEFAULT_UTILITY_MIN_PRIORITY
  const matcher = createMatcher(contextText)
  const entries = blocks.map((block, index) => {
    const tokens = Math.max(0, count(block))
    const evidence = evidenceHints(block)
    const features = staticFeatures(block, tokens, matcher, evidence)
    return {
      index,
      block,
      tokens,
      evidence,
      features,
      needsVerify: features.risk === 1,
      parentHeadingIdx: null,
      heading: null,
    }
  })
  annotateHeadings(entries)
  const { selected, assigned } = greedySelect({
    entries,
    weights: normalizedWeights,
    alpha: normalizedAlpha,
    budget,
    minPriority: floor,
  })
  if (selected.length === 0) return null

  const totalTokens = entries.reduce((sum, entry) => sum + entry.tokens, 0)
  let kept = keptFromSelection(entries, selected)
  let rendered = `${renderBlocks(kept)}${footerText({ kept, totalBlocks: entries.length, totalTokens, weights: normalizedWeights, alpha: normalizedAlpha })}`
  let renderedTokens = count(rendered)
  // The footer is part of the payload: the ceiling is a promise, so re-check it
  // with the footer included and give up the lowest-priority block (not the
  // lowest-weight one: priority is what bought it) until the result fits.
  while (renderedTokens > budget) {
    if (selected.length === 0) return null
    let drop = 0
    for (let index = 1; index < selected.length; index += 1) {
      const candidate = assigned.get(selected[index].index)
      const current = assigned.get(selected[drop].index)
      if (
        candidate.priority < current.priority
        || (candidate.priority === current.priority && selected[index].index > selected[drop].index)
      ) {
        drop = index
      }
    }
    selected.splice(drop, 1)
    kept = keptFromSelection(entries, selected)
    if (kept.length === 0) return null
    rendered = `${renderBlocks(kept)}${footerText({ kept, totalBlocks: entries.length, totalTokens, weights: normalizedWeights, alpha: normalizedAlpha })}`
    renderedTokens = count(rendered)
  }
  if (kept.length === 0) return null
  return {
    text: rendered,
    blocks: entries.length,
    kept: kept.length,
    omitted: entries.length - kept.length,
    tokens: renderedTokens,
    sources: collectSources(kept),
    verificationNeeded: kept.some((entry) => entry.needsVerify),
    weights: { ...normalizedWeights },
    alpha: normalizedAlpha,
    policyVersion: UTILITY_VIEW_VERSION,
  }
}

/**
 * Inspect the ranking without spending a budget.
 *
 * Returns one deterministic record per block so a test (or a future ablation
 * report) can see exactly which features and priority drove a selection.
 * Redundancy is filled in against the blocks the unbounded greedy pass ranked
 * ahead of it, which is the same order `utilityView` would try first; a block
 * with no positive priority is reported last with its final redundancy.
 *
 * @param {object} options
 * @param {string} options.text raw recall text
 * @param {string} [options.contextText] this turn's non-memory messages
 * @param {object} [options.weights] utility weights
 * @param {number} [options.alpha] priority exponent
 * @param {(text: string) => number} [options.count] token counter
 * @returns {Array<{index: number, tokens: number, features: Record<string, number>, utility: number, priority: number}>}
 */
export function scoreUtilityBlocks({
  text,
  contextText = '',
  count = estimateTokens,
  weights = DEFAULT_UTILITY_WEIGHTS,
  alpha = DEFAULT_UTILITY_ALPHA,
} = {}) {
  const blocks = splitBlocks(String(text ?? ''))
  const { weights: normalizedWeights } = normalizeUtilityWeights(weights)
  const { alpha: normalizedAlpha } = normalizeUtilityAlpha(alpha)
  const matcher = createMatcher(contextText)
  const entries = blocks.map((block, index) => {
    const tokens = Math.max(0, count(block))
    const evidence = evidenceHints(block)
    const features = staticFeatures(block, tokens, matcher, evidence)
    return {
      index,
      block,
      tokens,
      evidence,
      features,
      needsVerify: features.risk === 1,
      parentHeadingIdx: null,
      heading: null,
    }
  })
  annotateHeadings(entries)
  // Unbounded budget: this reports the *ranking*, not a rendered payload. No
  // headings are mounted, so a heading block is scored on its own content rather
  // than being skipped as "already delivered" for a child.
  const { assigned, redundancy } = greedySelect({
    entries,
    weights: normalizedWeights,
    alpha: normalizedAlpha,
    budget: Infinity,
    minPriority: DEFAULT_UTILITY_MIN_PRIORITY,
    mount: false,
  })
  return entries.map((entry) => {
    const recorded = assigned.get(entry.index)
    const features = recorded
      ? { ...recorded.features }
      : { ...entry.features, redundancy: redundancy[entry.index] }
    const utility = recorded ? recorded.utility : utilityOf(features, normalizedWeights)
    const priority = recorded ? recorded.priority : priorityOf(utility, entry.tokens, normalizedAlpha)
    return { index: entry.index, tokens: entry.tokens, features, utility, priority }
  })
}

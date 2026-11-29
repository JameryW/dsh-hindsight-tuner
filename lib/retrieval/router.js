/**
 * Layered retrieval router (v0.24, opt-in: `retrievalPolicy: 'adaptive'`).
 *
 * Why this exists: the built-in lane has one `autoInject` mode for the whole
 * session (`pages`, `recall`, `reflect`, `none`). That is a blunt instrument.
 * A debugging turn holding a fresh stack trace benefits from atomic facts
 * (recall), while an edit/review turn benefits from the curated Pages tree; the
 * very first turn has neither context nor pages yet and benefits from pages
 * first with recall as a cheap fallback. This module turns the already-observed
 * request shape into one deterministic, explainable decision so the lane can
 * layer those retrievals instead of picking one for the session.
 *
 * Design constraints:
 *   - PURE: no I/O, no clock, no randomness, no LLM. Given the same inputs it
 *     returns the same decision, which is what makes it testable as a table.
 *   - Reuses the lexical task classification from `lib/scenario.js` rather than
 *     inventing a second classifier: two independent prompt classifiers would
 *     drift and produce contradictory reasons for the same turn.
 *   - The router never widens what the user asked for: `autoInject: none` stays
 *     none and an explicit `reflect` stays on the lane's reflection path (the
 *     router represents it as `recall` but the lane never acts on that decision,
 *     because auto-reflection is a separate, explicit opt-in).
 *   - Every decision carries a stable `policyVersion`, a specific testable
 *     `reason`, and the budget fields the lane would use. Journal rows can
 *     therefore be replayed and compared across releases.
 *
 * v0.24 scope: the lane uses `action`, `reason`, `policyVersion`, `budgetTokens`
 * and `deadlineMs`. `recallTopK`, `pageLimit`, `allowReflectionTool` and
 * `viewPolicy` are schema-stable hints: they are recorded and reserved for the
 * utility compiler, but the current lane does not send them to the server. This
 * is deliberately documented instead of silently implied.
 */

import { classifyTask } from '../scenario.js'

/**
 * Stable identity of this decision procedure. Bump the trailing `@N` only when
 * the action table changes; the journal compares rows by this string, so an
 * eval can tell a policy change apart from a data change.
 */
export const RETRIEVAL_POLICY_VERSION = 'dsh-hindsight-tuner/retrieval-policy@1'

/** Hybrid pages-then-recall fallback requires at least this much budget left. */
export const HYBRID_RECALL_MIN_REMAINING_MS = 400

/** Every action the router may return. */
export const RETRIEVAL_ACTIONS = Object.freeze(['none', 'pages', 'recall', 'hybrid'])

/** View policy hints a decision can carry. */
export const RETRIEVAL_VIEW_POLICIES = Object.freeze(['truncate', 'utility-ranked'])

const DEFAULT_PAGE_LIMIT = 5
const DEFAULT_RECALL_MAX_TOKENS = 2000
const MIN_RECALL_TOP_K = 3
const MAX_RECALL_TOP_K = 12
const TOKENS_PER_RECALL_HIT = 250

function positiveInteger(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0
}

function clampInteger(value, min, max, fallback) {
  const number = positiveInteger(value)
  if (number === 0) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * Decide how this turn's built-in retrieval should be layered.
 *
 * Precedence, most to least specific:
 *   1. `autoInject: none` — an explicit opt-out is never overridden.
 *   2. `autoInject: reflect` — explicit reflection is never auto-chosen; the
 *      decision only documents that the lane keeps its reflection path.
 *   3. first turn — nothing is in context yet, so pages first with recall as a
 *      fallback when pages is empty and enough budget remains.
 *   4. debug/failure prompt — atomic pitfall facts are the likely evidence.
 *   5. review/edit/question/default — curated Pages are the better first read.
 *
 * @param {object} [input]
 * @param {string} [input.promptText] the claimed user prompt for this step
 * @param {boolean} [input.firstTurn] true when the session has not injected yet
 * @param {number} [input.turn] alternative first-turn signal: turn 0 is first
 * @param {string} [input.mode] legacy `autoInject` value: pages|recall|reflect|none
 * @param {number} [input.pageLimit] configured page search limit
 * @param {number} [input.recallMaxTokens] configured fact-recall token ceiling
 * @param {number} [input.deadlineMs] absolute budget the lane is willing to spend
 * @returns {{
 *   action: 'none'|'pages'|'recall'|'hybrid',
 *   budgetTokens: number,
 *   deadlineMs: number,
 *   recallTopK: number,
 *   pageLimit: number,
 *   allowReflectionTool: false,
 *   viewPolicy: 'truncate'|'utility-ranked',
 *   reason: string,
 *   policyVersion: string,
 * }}
 */
export function routeRetrieval({
  promptText = '',
  firstTurn = undefined,
  turn = undefined,
  mode = 'pages',
  pageLimit = DEFAULT_PAGE_LIMIT,
  recallMaxTokens = DEFAULT_RECALL_MAX_TOKENS,
  deadlineMs = 0,
} = {}) {
  const configuredMode = typeof mode === 'string' ? mode.trim().toLowerCase() : ''
  const pageCeiling = clampInteger(pageLimit, 1, 25, DEFAULT_PAGE_LIMIT)
  const tokenCeiling = clampInteger(recallMaxTokens, 100, 20000, DEFAULT_RECALL_MAX_TOKENS)
  const budget = Number.isFinite(Number(deadlineMs)) && Number(deadlineMs) > 0 ? Math.trunc(Number(deadlineMs)) : 0
  const recallTopK = Math.max(
    MIN_RECALL_TOP_K,
    Math.min(MAX_RECALL_TOP_K, Math.max(1, Math.round(tokenCeiling / TOKENS_PER_RECALL_HIT))),
  )
  const decision = (action, reason, { viewPolicy = 'truncate', proxied = false } = {}) => ({
    action,
    // `proxied` marks an explicit lane mode the router only represents (none /
    // reflect): it must not advertise a retrieval budget the lane will not use.
    budgetTokens: proxied ? 0 : tokenCeiling,
    deadlineMs: proxied ? 0 : budget,
    recallTopK: proxied ? 0 : recallTopK,
    pageLimit: proxied ? 0 : pageCeiling,
    allowReflectionTool: false,
    viewPolicy,
    reason,
    policyVersion: RETRIEVAL_POLICY_VERSION,
  })

  // 1. Explicit opt-out: the router must never resurrect retrieval the user
  //    turned off. Everything else is unreachable for `none`.
  if (configuredMode === 'none') {
    return decision('none', 'autoInject is none: explicit opt-out, no retrieval', { proxied: true })
  }

  // 2. Explicit reflection is a lane mode, not a routing decision. Represent it
  //    as recall (same evidence family) but keep a zero budget and a reason that
  //    says the router does not own the reflection path.
  if (configuredMode === 'reflect') {
    return decision('recall', 'autoInject is reflect: explicit reflection stays on the lane path; the router never auto-reflects', { proxied: true })
  }

  // 3. First turn: no pages may exist yet and nothing is in context, so try the
  //    curated pages first and fall back to raw facts only when that yielded
  //    nothing. The 400 ms floor keeps the fallback from starting a request it
  //    cannot finish inside the same absolute budget.
  const isFirstTurn = firstTurn === true || (firstTurn !== true && firstTurn !== false && Number(turn) === 0)
  if (isFirstTurn) {
    return decision(
      'hybrid',
      `first turn: pages first, recall fallback when pages is empty and at least ${HYBRID_RECALL_MIN_REMAINING_MS}ms remain`,
      { viewPolicy: 'utility-ranked' },
    )
  }

  // 4./5. The lexical task classifier is the single prompt authority (it is also
  // what `budgetPolicy: scenario` uses), so an adaptive retrieval choice and a
  // scenario budget choice never disagree on what kind of turn this is.
  const task = classifyTask(promptText)
  if (task.kind === 'debug') {
    return decision('recall', 'debug/failure prompt: recall atomic facts first', { viewPolicy: 'utility-ranked' })
  }
  if (task.kind === 'review') {
    return decision('pages', 'review task: structured pages first')
  }
  if (task.kind === 'edit') {
    return decision('pages', 'edit task: structured pages first')
  }
  if (task.kind === 'question') {
    return decision('pages', 'question task: structured pages first')
  }
  return decision('pages', 'no task signal: structured pages first')
}

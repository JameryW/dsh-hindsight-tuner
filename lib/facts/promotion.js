/**
 * Per-type evidence policy and the promotion decision.
 *
 * A fact may only become `verified` through evidence, never because a task
 * succeeded, a model said so, or a command was run. That is the whole point of
 * the registry: "the fix worked" is not evidence that "this is the project's
 * convention". This module answers one question — given a fact and the result of
 * running validators over its evidence refs, what status may the fact have? —
 * and deliberately cannot look at anything else.
 *
 * The per-type policy below is the minimum *kind* of evidence each claim type
 * needs. Every evidence ref on the fact must still pass (100% coverage), so the
 * policy is a floor, not a shortcut: a convention fact with one passing
 * `source-code` ref and one unknown `git-diff` ref is `unverified`, not verified.
 *
 * Status rules, in evaluation order:
 *   1. No evidence refs      -> `unverified` (nothing to prove).
 *   2. Any validator failure -> `quarantined` (hard evidence against the claim;
 *      kept for audit, never injected as truth). This beats unknown evidence:
 *      a known contradiction is more important than an incomplete check.
 *   3. `hypothesis`          -> never auto-promoted. Even with 100% passing
 *      evidence it stays `unverified`; hypotheses are promoted by a human or a
 *      later fact that replaces them.
 *   4. Any unknown/missing   -> `unverified` with a reason per ref. Unknown must
 *      block, because "I could not check" is not "it is true".
 *   5. Policy not met        -> `unverified` naming the required evidence kinds.
 *   6. Otherwise             -> `verified`.
 *
 * `evaluatePromotion` is pure and synchronous: the registry runs the async
 * validators first and passes their report in. That keeps the decision testable
 * without spawning Git and makes the exact same function usable by a future
 * offline audit.
 */

import { FACT_TYPES, EVIDENCE_TYPES } from './model.js'

/** Version of this decision procedure, recorded on facts/traces. */
export const PROMOTION_POLICY_VERSION = 'dsh-hindsight-tuner/fact-promotion@1'

/**
 * Minimum evidence kinds per fact type.
 *
 * Rationale: a preference is only a preference if the user said so; a
 * convention/architecture fact must be visible in code or history; an
 * experience comes from a test or runtime trace; a procedure must be grounded
 * in configuration/source/tests; a decision needs a diff, a proof or a user
 * confirmation. `hypothesis` is intentionally empty — hypotheses are never
 * auto-promoted.
 */
export const PROMOTION_POLICY = Object.freeze({
  preference: Object.freeze(['user-confirmation']),
  convention: Object.freeze(['config-value', 'source-code', 'git-diff']),
  'architecture-fact': Object.freeze(['source-code', 'git-diff']),
  experience: Object.freeze(['test-result', 'runtime-trace']),
  procedure: Object.freeze(['config-value', 'source-code', 'test-result']),
  decision: Object.freeze(['git-diff', 'formal-proof', 'user-confirmation']),
  hypothesis: Object.freeze([]),
})

const MAX_REASONS = 16
const MAX_REASON_CHARS = 240

function clip(text, limit = 160) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

function toIso(now) {
  if (now instanceof Date) return now.toISOString()
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now).toISOString()
  if (typeof now === 'string' && !Number.isNaN(Date.parse(now))) return new Date(now).toISOString()
  return new Date().toISOString()
}

/** Accept only the documented validator statuses; anything else is unknown. */
function normalizeStatus(value) {
  if (value === 'pass' || value === 'fail' || value === 'unknown') return value
  if (value === 'failed') return 'fail'
  if (value === 'passed') return 'pass'
  return 'unknown'
}

function descriptionOf(result) {
  const details = result?.details
  if (typeof details === 'string' && details.trim()) return clip(details)
  if (details && typeof details === 'object') {
    // Only known, short scalars: detail objects must never smuggle page bodies
    // or prompts into a fact's stored reasons.
    const parts = []
    for (const key of ['reason', 'message', 'path', 'expected', 'actual', 'code']) {
      const value = details[key]
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        parts.push(`${key}=${clip(value, 60)}`)
      }
    }
    if (parts.length > 0) return clip(parts.join(' '))
  }
  return ''
}

/**
 * Map validator results onto evidence refs.
 *
 * The validator registry contract is `validateAll()` -> `{ results, coverage }`.
 * `coverage.evidenceRefs` is the authoritative per-ref view (`{index,status}`);
 * `results` may carry explicit indexes, and when a validator registry returns one
 * result per ref in order without indexes we map positionally. Recorded
 * `evidenceRef.result` is intentionally *not* used here: a fact cannot verify
 * itself by storing "pass" in its own evidence.
 */
function mapEvidenceStatuses(refs, validationResults) {
  const statuses = refs.map(() => null)
  const details = refs.map(() => null)

  const applyEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return
    const index = entry.index ?? entry.evidenceIndex ?? entry.evidenceRefIndex
    if (!Number.isInteger(index) || index < 0 || index >= refs.length) return
    if (statuses[index] !== null) return
    statuses[index] = normalizeStatus(entry.status)
    details[index] = entry
  }

  if (Array.isArray(validationResults)) {
    const hasExplicitIndex = validationResults.some((entry) =>
      Number.isInteger(entry?.index ?? entry?.evidenceIndex ?? entry?.evidenceRefIndex))
    if (hasExplicitIndex || validationResults.length !== refs.length) {
      for (const entry of validationResults) applyEntry(entry)
    } else {
      // One result per evidence ref, in declaration order (T2 validator
      // contract); use position when no index is present.
      for (const [index, entry] of validationResults.entries()) {
        if (!entry || typeof entry !== 'object') continue
        statuses[index] = normalizeStatus(entry.status)
        details[index] = entry
      }
    }
    return { statuses, details }
  }

  if (!validationResults || typeof validationResults !== 'object') return { statuses, details }

  if (Array.isArray(validationResults.coverage?.evidenceRefs)) {
    for (const entry of validationResults.coverage.evidenceRefs) applyEntry(entry)
  }
  // `validateAll()` separates unknown/unimplemented refs into their own arrays
  // with a human reason ("no-validator", "not-implemented"). Carry that reason
  // into the decision so an unverified fact says *why* it could not be checked,
  // not just that it is unknown.
  for (const source of [validationResults.unimplemented, validationResults.unknowns]) {
    if (!Array.isArray(source)) continue
    for (const entry of source) {
      const index = entry?.index
      if (!Number.isInteger(index) || index < 0 || index >= refs.length) continue
      const reason = typeof entry.reason === 'string' ? entry.reason : null
      if (!reason) continue
      const base = details[index] ?? { index, status: 'unknown' }
      details[index] = base.details ? { ...base } : { ...base, details: reason }
    }
  }
  if (Array.isArray(validationResults.results)) {
    const results = validationResults.results
    const hasExplicitIndex = results.some((entry) =>
      Number.isInteger(entry?.index ?? entry?.evidenceIndex ?? entry?.evidenceRefIndex))
    if (hasExplicitIndex || results.length !== refs.length) {
      for (const entry of results) applyEntry(entry)
    } else {
      for (const [index, entry] of results.entries()) {
        if (statuses[index] !== null) continue
        if (!entry || typeof entry !== 'object') continue
        statuses[index] = normalizeStatus(entry.status)
        details[index] = entry
      }
    }
  }
  return { statuses, details }
}

/**
 * Decide the promotion status of one fact given validator output.
 *
 * @param {object} fact stored fact record (must carry `type` and `evidenceRefs`)
 * @param {object} [options]
 * @param {object|object[]} [options.validationResults] output of `validateAll()` (or an array of per-ref results)
 * @param {number|Date|string} [options.now] decision time (tests inject a fixed value)
 * @returns {{
 *   status: 'verified'|'unverified'|'quarantined',
 *   reasons: string[],
 *   coverage: {total: number, passed: number, failed: number, unknown: number, percent: number},
 *   requiredEvidence: string[],
 *   policyVersion: string,
 *   decidedAt: string,
 *   evidence: Array<{index: number, type: string|null, status: string, validatorId: string|null, method: string|null}>,
 * }}
 */
export function evaluatePromotion(fact, options = {}) {
  const now = options.now
  const decidedAt = toIso(now)
  const type = typeof fact?.type === 'string' ? fact.type : ''
  const refs = Array.isArray(fact?.evidenceRefs) ? fact.evidenceRefs : []
  const policy = PROMOTION_POLICY[type] ?? []
  const requiredEvidence = policy.slice()
  const reasons = []

  if (!FACT_TYPES.includes(type)) {
    return {
      status: 'unverified',
      reasons: [`unknown fact type ${JSON.stringify(type)}; cannot apply an evidence policy`],
      coverage: { total: refs.length, passed: 0, failed: 0, unknown: refs.length, percent: 0 },
      requiredEvidence,
      policyVersion: PROMOTION_POLICY_VERSION,
      decidedAt,
      evidence: [],
    }
  }

  if (refs.length === 0) {
    return {
      status: 'unverified',
      reasons: ['no evidence refs: at least one verifiable evidence ref is required for promotion'],
      coverage: { total: 0, passed: 0, failed: 0, unknown: 0, percent: 0 },
      requiredEvidence,
      policyVersion: PROMOTION_POLICY_VERSION,
      decidedAt,
      evidence: [],
    }
  }

  const { statuses, details } = mapEvidenceStatuses(refs, options.validationResults)
  let passed = 0
  let failed = 0
  let unknown = 0
  const failedReasons = []
  const unknownReasons = []
  const evidence = []

  for (let index = 0; index < refs.length; index += 1) {
    const ref = refs[index] ?? {}
    const refType = typeof ref.type === 'string' ? ref.type : null
    const entry = details[index]
    const status = statuses[index] ?? 'unknown'
    const validatorId = typeof entry?.validatorId === 'string' ? entry.validatorId : null
    const method = typeof entry?.method === 'string' ? entry.method : null
    evidence.push({ index, type: refType, status, validatorId, method })
    if (status === 'pass') {
      passed += 1
    } else if (status === 'fail') {
      failed += 1
      const via = validatorId ? ` via ${validatorId}` : ''
      const why = descriptionOf(entry)
      failedReasons.push(`evidence[${index}] (${refType ?? 'unknown type'}) failed validation${via}${why ? `: ${why}` : ''}`)
    } else {
      unknown += 1
      const why = descriptionOf(entry)
      const verb = statuses[index] === null ? 'has no validator result' : 'is unknown'
      unknownReasons.push(`evidence[${index}] (${refType ?? 'unknown type'}) ${verb}${why ? `: ${why}` : ''}`)
    }
  }

  const total = refs.length
  const coverage = {
    total,
    passed,
    failed,
    unknown,
    percent: total === 0 ? 0 : Math.round((passed / total) * 100),
  }

  let status
  if (failed > 0) {
    status = 'quarantined'
    reasons.push(`evidence validation failed: ${failed} of ${total} evidence ref(s) did not pass`)
  } else if (type === 'hypothesis') {
    status = 'unverified'
    reasons.push('hypothesis facts are never auto-promoted; a human or a replacing fact must decide')
  } else if (unknown > 0) {
    status = 'unverified'
    reasons.push(`evidence coverage is ${coverage.percent}% (${passed}/${total} passed); unknown evidence blocks promotion`)
  } else {
    const policyMet = refs.some((ref, index) =>
      policy.includes(ref?.type) && evidence[index]?.status === 'pass')
    if (!policyMet) {
      status = 'unverified'
      reasons.push(
        `type ${type} requires passing evidence of type: ${requiredEvidence.join(', ')}; ` +
          'none of the evidence refs matched the policy',
      )
    } else {
      status = 'verified'
      reasons.push(`all ${total} evidence ref(s) passed and the ${type} policy was satisfied`)
    }
  }

  for (const reason of failedReasons) if (reasons.length < MAX_REASONS) reasons.push(reason)
  for (const reason of unknownReasons) {
    if (reasons.length < MAX_REASONS) reasons.push(reason)
  }

  return {
    status,
    reasons: reasons.slice(0, MAX_REASONS).map((reason) => clip(reason, MAX_REASON_CHARS)),
    coverage,
    requiredEvidence,
    policyVersion: PROMOTION_POLICY_VERSION,
    decidedAt,
    evidence,
  }
}

/**
 * Sorted, unique validator ids from a `validateAll()` report.
 *
 * The registry stores these in `verificationMethod`, so a reader can tell which
 * validators actually produced the decision without re-running them.
 *
 * @param {object|object[]|null} validationResults
 * @returns {string[]}
 */
export function validatorIdsFromReport(validationResults) {
  const entries = Array.isArray(validationResults)
    ? validationResults
    : Array.isArray(validationResults?.results)
      ? validationResults.results
      : []
  const ids = new Set()
  for (const entry of entries) {
    if (entry && typeof entry.validatorId === 'string' && entry.validatorId.trim()) {
      ids.add(clip(entry.validatorId, 60))
    }
  }
  return [...ids].sort()
}

/** Evidence types accepted by the model; re-exported for policy displays. */
export { EVIDENCE_TYPES }

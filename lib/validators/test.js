/**
 * Recorded test-result validator (`id: 'test-result'`).
 *
 * A `test-result` evidence ref records that a test command/report was observed
 * to pass or fail, e.g. `{type: 'test-result', uri: 'node --test
 * test/facts.mjs', result: 'pass'}`. This validator checks the *record*, not the
 * world: it does not run the command, does not read a test report, and cannot
 * tell whether the record is honest.
 *
 * ── Security boundary (why no command execution) ────────────────────────────
 * `uri` is free text supplied with a fact. Executing it would give anyone who
 * can write a fact (a model, an imported document, a shared bank entry) remote
 * code execution inside the agent's process with the user's credentials. That
 * is a different trust level from "run this repository's known test script",
 * and it needs an explicit opt-in, a configured allowlist, a timeout, and user
 * consent. v0.25 therefore validates only the recorded result. If command
 * execution is added later, it must not reuse this path implicitly.
 *
 * Consequences: `result: 'pass'` is treated as `pass` because a caller asked
 * "is the stored evidence internally consistent and recorded as passing?" — the
 * promotion policy decides whether a recorded test-result is strong enough
 * evidence for a fact type. A missing/invalid/`unknown` result is `unknown`, not
 * a failure: absence of a record is not evidence against the claim.
 */

import { combineValidationResults, createValidator } from './registry.js'

/** Stable validator id (`EvidenceRef.validatorId` / coverage attribution). */
export const TEST_RESULT_VALIDATOR_ID = 'test-result'

/** Method label recorded on every result from this validator. */
export const TEST_RESULT_METHOD = 'recorded-test-result'

/**
 * Normalise a recorded result. Only the exact lowercase contract values count;
 * anything else (including `'PASS'`, `'passed'`, `'ok'`) is invalid rather than
 * optimistically coerced, so a malformed fact cannot become verified by case.
 *
 * @param {unknown} value
 * @returns {'pass'|'fail'|'unknown'|null}
 */
function recordedResultOf(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === 'pass' || trimmed === 'fail' || trimmed === 'unknown' ? trimmed : null
}

/**
 * Validate one test-result ref.
 *
 * @param {object} ref EvidenceRef
 * @returns {{status: string, method: string, details: object}}
 */
function validateTestResultRef(ref) {
  const recorded = recordedResultOf(ref.result)
  const uri = typeof ref.uri === 'string' ? ref.uri.trim() : ''
  const details = {
    uri,
    recorded: recorded ?? (typeof ref.result === 'string' ? ref.result.slice(0, 120) : null),
    // These two fields make the limit explicit in every journaled/aggregated
    // result: the validator trusts a record and executed nothing.
    executed: false,
    trustBoundary: 'recorded result only; command execution is not implemented',
  }
  if (recorded === 'pass') return { status: 'pass', method: TEST_RESULT_METHOD, details }
  if (recorded === 'fail') {
    return { status: 'fail', method: TEST_RESULT_METHOD, details: { ...details, reason: 'recorded test result is fail' } }
  }
  if (recorded === 'unknown') {
    return { status: 'unknown', method: TEST_RESULT_METHOD, details: { ...details, reason: 'recorded test result is unknown' } }
  }
  return {
    status: 'unknown',
    method: TEST_RESULT_METHOD,
    details: { ...details, reason: 'no valid recorded test result (expected pass|fail|unknown)' },
  }
}

/**
 * Create the recorded test-result validator.
 *
 * Supports every `test-result` ref regardless of whether a result is present,
 * so a missing/invalid result is reported as an explicit `unknown` with a reason
 * instead of vanishing as "no validator".
 *
 * @returns {{id: string, supports: Function, validate: Function}}
 */
export function createTestValidator() {
  const supportsRef = (ref) => Boolean(ref) && typeof ref === 'object' && ref.type === 'test-result'

  return createValidator({
    id: TEST_RESULT_VALIDATOR_ID,
    supports(fact) {
      const refs = Array.isArray(fact?.evidenceRefs) ? fact.evidenceRefs : []
      return refs.some(supportsRef)
    },
    async validate(fact) {
      try {
        const refs = Array.isArray(fact?.evidenceRefs) ? fact.evidenceRefs : []
        const supported = refs.filter(supportsRef)
        if (supported.length === 0) {
          return {
            status: 'unknown',
            method: TEST_RESULT_METHOD,
            details: { reason: 'no test-result evidence ref', executed: false },
          }
        }
        return combineValidationResults(supported.map(validateTestResultRef))
      } catch (error) {
        return {
          status: 'unknown',
          method: TEST_RESULT_METHOD,
          details: {
            reason: `test-result validator failed: ${String(error?.message ?? error).slice(0, 200)}`,
            executed: false,
          },
        }
      }
    },
  })
}

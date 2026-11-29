/**
 * Human-confirmation validator (`id: 'human'`).
 *
 * `user-confirmation` evidence records that a human confirmed a claim, e.g.
 * `{type: 'user-confirmation', uri: 'user:confirmed'}` or
 * `{type: 'user-confirmation', uri: 'slack:thread/123#456'}`. Preference facts
 * rely on this validator because a preference usually has no machine-checkable
 * artifact at all.
 *
 * Honest limit: this validator proves nothing about the human. It checks that a
 * non-empty reference was recorded and returns `pass`; there is no signature, no
 * identity provider and no way for the plugin to tell a real user message from a
 * model writing "the user confirmed". That is why the promotion policy still
 * decides how much weight a preference gets, and why a user-confirmation ref is
 * labelled by its `uri` (the boolean fact stays attributable). Making this
 * stronger requires an external attestation scheme, which v0.25 does not have.
 *
 * An empty/missing `uri` is `unknown`: there is no confirmation to point at, so
 * the evidence must not verify anything.
 */

import { combineValidationResults, createValidator } from './registry.js'

/** Stable validator id (`EvidenceRef.validatorId` / coverage attribution). */
export const HUMAN_VALIDATOR_ID = 'human'

/** Method label recorded on every result from this validator. */
export const HUMAN_CONFIRMATION_METHOD = 'user-confirmation'

/**
 * Validate one user-confirmation ref.
 *
 * @param {object} ref EvidenceRef
 * @returns {{status: string, method: string, details: object}}
 */
function validateHumanRef(ref) {
  const uri = typeof ref.uri === 'string' ? ref.uri.trim() : ''
  if (!uri) {
    return {
      status: 'unknown',
      method: HUMAN_CONFIRMATION_METHOD,
      details: { reason: 'user-confirmation evidence needs a non-empty uri reference' },
    }
  }
  return {
    status: 'pass',
    method: HUMAN_CONFIRMATION_METHOD,
    details: {
      confirmedBy: uri,
      // The plugin can validate that a reference exists, not that a human
      // actually said this; recording it on every result keeps that explicit.
      attestation: 'reference-only; identity is not cryptographically verified',
    },
  }
}

/**
 * Create the human-confirmation validator.
 *
 * Supports every `user-confirmation` ref (including one with an empty uri) so an
 * empty confirmation is reported as `unknown` with a specific reason instead of
 * disappearing as "no registered validator".
 *
 * @returns {{id: string, supports: Function, validate: Function}}
 */
export function createHumanValidator() {
  const supportsRef = (ref) => Boolean(ref) && typeof ref === 'object' && ref.type === 'user-confirmation'

  return createValidator({
    id: HUMAN_VALIDATOR_ID,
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
            method: HUMAN_CONFIRMATION_METHOD,
            details: { reason: 'no user-confirmation evidence ref' },
          }
        }
        return combineValidationResults(supported.map(validateHumanRef))
      } catch (error) {
        return {
          status: 'unknown',
          method: HUMAN_CONFIRMATION_METHOD,
          details: { reason: `human validator failed: ${String(error?.message ?? error).slice(0, 200)}` },
        }
      }
    },
  })
}

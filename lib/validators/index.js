/**
 * Validator registry barrel: the default validator set and the honest coverage
 * report callers need before they trust a validation result.
 *
 * Why a barrel with gap reporting: `createDefaultValidatorRegistry()` makes it
 * easy to validate a fact, and "no validator ran for this evidence ref" is easy
 * to confuse with "this ref is fine". The registry already reports unknown refs
 * per validation; `coverageGaps()` states the release-level truth so the plugin
 * (or a person) can see which evidence types are only recorded, only trusted,
 * or only relied on. In v0.36 every evidence type has a default validator:
 *
 * | evidence type     | validator     | strength                                   |
 * |-------------------|---------------|--------------------------------------------|
 * | git-diff          | git           | commit exists, path at commit, blob hash   |
 * | source-code       | git / file    | commit-pinned, otherwise workspace hash    |
 * | config-value      | file          | workspace content hash                     |
 * | test-result       | test-result   | recorded pass/fail only — never executed   |
 * | user-confirmation | human         | reference exists only — no identity proof  |
 * | runtime-trace     | runtime-trace | claim-bound JSON trace, never executed     |
 * | formal-proof      | formal-proof  | claim-bound JSON proof record, never run   |
 *
 * `config-value` is deliberately handled by the FileValidator rather than a
 * separate config parser: a config fact is evidence that a specific config file
 * had specific content, which is exactly a content hash. The two artifact
 * validators check at-rest bytes, a strict envelope schema, the claim binding
 * and a recorded pass — they never execute a trace or invoke a proof checker.
 * No command execution, no automatic fact extraction, and no model-visible text
 * is produced here.
 */

import {
  DEFAULT_MAX_FILE_BYTES,
  EVIDENCE_TYPES,
  UNIMPLEMENTED_EVIDENCE_TYPES,
  VALIDATION_STATUSES,
  combineValidationResults,
  createValidator,
  createValidatorRegistry,
  shortError,
  toJsonSafe,
} from './registry.js'
import {
  GIT_EVIDENCE_TYPES,
  GIT_VALIDATOR_ID,
  createGitRunner,
  createGitValidator,
} from './git.js'
import {
  FILE_EVIDENCE_TYPES,
  FILE_VALIDATOR_ID,
  createFileValidator,
  hashFileSha256,
} from './file.js'
import {
  TEST_RESULT_METHOD,
  TEST_RESULT_VALIDATOR_ID,
  createTestValidator,
} from './test.js'
import {
  HUMAN_CONFIRMATION_METHOD,
  HUMAN_VALIDATOR_ID,
  createHumanValidator,
} from './human.js'
import {
  ARTIFACT_EVIDENCE_TYPES,
  DEFAULT_MAX_ARTIFACT_BYTES,
  FORMAL_PROOF_METHOD,
  FORMAL_PROOF_SCHEMA,
  FORMAL_PROOF_VALIDATOR_ID,
  HARD_MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_SUMMARY_CHARS,
  MAX_PROOF_CHECKER_CHARS,
  RUNTIME_TRACE_METHOD,
  RUNTIME_TRACE_SCHEMA,
  RUNTIME_TRACE_VALIDATOR_ID,
  createFormalProofValidator,
  createRuntimeTraceValidator,
} from './artifact.js'

/** Schema tag for `coverageGaps()`; bump on incompatible field changes. */
export const VALIDATOR_COVERAGE_SCHEMA = 'dsh-hindsight-tuner/validator-coverage@1'

/** Stable validator ids, keyed by role. */
export const VALIDATOR_IDS = Object.freeze({
  git: GIT_VALIDATOR_ID,
  file: FILE_VALIDATOR_ID,
  testResult: TEST_RESULT_VALIDATOR_ID,
  human: HUMAN_VALIDATOR_ID,
  runtimeTrace: RUNTIME_TRACE_VALIDATOR_ID,
  formalProof: FORMAL_PROOF_VALIDATOR_ID,
})

/** The ids of the default registry's validators, sorted. */
export const DEFAULT_VALIDATOR_IDS = Object.freeze(
  Object.values(VALIDATOR_IDS).slice().sort(),
)

/**
 * Create the default registry: Git, workspace-file, recorded-test-result,
 * human-confirmation and claim-bound artifact validators, plus any
 * caller-supplied extras.
 *
 * @param {object} [options]
 * @param {Function|{now?: Function}} [options.clock] `checkedAt` fallback clock
 * @param {Array<object>} [options.extraValidators] additional validators; ids
 *   must not collide with the default ones (a duplicate throws at construction)
 * @returns {ReturnType<typeof createValidatorRegistry>}
 */
export function createDefaultValidatorRegistry({ clock, extraValidators = [] } = {}) {
  const validators = [
    createGitValidator(),
    createFileValidator(),
    createTestValidator(),
    createHumanValidator(),
    createRuntimeTraceValidator(),
    createFormalProofValidator(),
    ...extraValidators,
  ]
  return createValidatorRegistry({ validators, clock })
}

/**
 * Report what the default validator set can and cannot prove.
 *
 * Returns a fresh object every call (callers may annotate it). `implemented`
 * lists every evidence type with a real check, including which validator ids
 * handle it; `unimplemented` lists evidence types that are always `unknown`, so
 * a ref of that type can never promote a fact (empty since v0.36). `notes`
 * carries the limits that do not fit a single type: recorded results/artifacts
 * are never executed or semantically judged, confirmations are not attested, and
 * atomic-fact/index state is not an evidence type.
 *
 * @returns {{
 *   schema: string,
 *   evidenceTypes: string[],
 *   implemented: Array<{type: string, validatorIds: string[], note: string}>,
 *   unimplemented: Array<{type: string, reason: string, note: string}>,
 *   notes: string[],
 * }}
 */
export function coverageGaps() {
  const implemented = [
    {
      type: 'git-diff',
      validatorIds: [GIT_VALIDATOR_ID],
      note: 'requires commitSha: commit exists, optional path at the commit, optional sha256 of the blob',
    },
    {
      type: 'source-code',
      validatorIds: [GIT_VALIDATOR_ID, FILE_VALIDATOR_ID],
      note: 'commitSha pins the ref to the Git validator; a workspace ref without commitSha is checked by content hash',
    },
    {
      type: 'config-value',
      validatorIds: [FILE_VALIDATOR_ID],
      note: 'handled by FileValidator: workspace content hash only, never by parsing/evaluating the config',
    },
    {
      type: 'test-result',
      validatorIds: [TEST_RESULT_VALIDATOR_ID],
      note: 'recorded result only; commands are never executed, so a pass is a stored claim not a fresh run',
    },
    {
      type: 'user-confirmation',
      validatorIds: [HUMAN_VALIDATOR_ID],
      note: 'a non-empty reference passes; identity/attestation is not cryptographically verified',
    },
    {
      type: 'runtime-trace',
      validatorIds: [RUNTIME_TRACE_VALIDATOR_ID],
      note: 'claim-bound JSON artifact: workspace sha256 + strict schema + claimHash binding; recorded outcome pass required, never executed',
    },
    {
      type: 'formal-proof',
      validatorIds: [FORMAL_PROOF_VALIDATOR_ID],
      note: 'claim-bound JSON proof record: workspace sha256 + strict schema + claimHash binding; recorded result pass required, never machine-checked',
    },
  ]
  const unimplemented = UNIMPLEMENTED_EVIDENCE_TYPES.map((type) => ({
    type,
    reason: 'not-implemented',
    note: 'no validator in v0.25; evidence of this type is reported unknown and can never promote a fact',
  }))
  return {
    schema: VALIDATOR_COVERAGE_SCHEMA,
    evidenceTypes: [...EVIDENCE_TYPES],
    implemented,
    unimplemented,
    notes: [
      'config-value is handled by FileValidator (workspace content hash); a config-value ref with a commitSha has no validator.',
      'git-diff/source-code refs without a commitSha fall back to FileValidator for source-code; a git-diff without commitSha has no validator.',
      'test-result is recorded-only: TestValidator never spawns a command, so passing evidence is a stored claim.',
      'user-confirmation is reference-only: there is no signature or identity provider behind it.',
      'runtime-trace and formal-proof are recorded artifacts: a passing envelope proves at-rest hash + strict schema + claim binding + a recorded pass, not that the trace was produced by running the program or that the proof was machine-checked. Nothing is executed, and a commitSha-pinned artifact ref is reported unknown.',
      'artifact evidence is read-only and bounded (256 KiB default, 5 MiB hard cap); uri must be repo-relative and contentHash must match the exact artifact bytes.',
      'atomic-fact and search-index state are not evidence types: a fact cannot cite another fact or an index lookup as evidence, and nothing here extracts or injects memory automatically.',
    ],
  }
}

export {
  ARTIFACT_EVIDENCE_TYPES,
  DEFAULT_MAX_ARTIFACT_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  EVIDENCE_TYPES,
  FORMAL_PROOF_METHOD,
  FORMAL_PROOF_SCHEMA,
  FORMAL_PROOF_VALIDATOR_ID,
  GIT_EVIDENCE_TYPES,
  FILE_EVIDENCE_TYPES,
  HARD_MAX_ARTIFACT_BYTES,
  HUMAN_CONFIRMATION_METHOD,
  MAX_ARTIFACT_SUMMARY_CHARS,
  MAX_PROOF_CHECKER_CHARS,
  RUNTIME_TRACE_METHOD,
  RUNTIME_TRACE_SCHEMA,
  RUNTIME_TRACE_VALIDATOR_ID,
  TEST_RESULT_METHOD,
  UNIMPLEMENTED_EVIDENCE_TYPES,
  VALIDATION_STATUSES,
  combineValidationResults,
  createFileValidator,
  createFormalProofValidator,
  createGitRunner,
  createGitValidator,
  createHumanValidator,
  createRuntimeTraceValidator,
  createTestValidator,
  createValidator,
  createValidatorRegistry,
  hashFileSha256,
  shortError,
  toJsonSafe,
}
export { FILE_VALIDATOR_ID, GIT_VALIDATOR_ID, HUMAN_VALIDATOR_ID, TEST_RESULT_VALIDATOR_ID }

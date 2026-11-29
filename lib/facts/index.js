/**
 * Fact Registry public surface (v0.25.0 foundation).
 *
 * One import for the tool/command wiring: the record model, the durable store,
 * the registry lifecycle, the promotion policy and version-aware invalidation.
 * The barrel intentionally exports *functions and constants*, not pre-built
 * singletons: the caller chooses the store directory (`HINDSIGHT_TUNER_FACT_DIR`
 * in tests), the clock (deterministic tests) and the validator registry,
 * because none of those should be global state in a plugin.
 *
 * Nothing in this barrel touches the model context: facts are explicit-only and
 * there is no automatic injection or extraction in v0.25.0.
 */

export {
  // Schema + vocabularies
  FACT_REGISTRY_SCHEMA,
  FACT_TYPES,
  FACT_STATUSES,
  EVIDENCE_TYPES,
  TERMINAL_FACT_STATUSES,
  FACT_STATUS_TRANSITIONS,
  MAX_CLAIM_CHARS,
  MAX_EVIDENCE_REFS,
  MAX_SOURCE_MEMORY_IDS,
  MAX_SUPERSEDES,
  MAX_FACTS,
  MAX_STORE_BYTES,
  // Errors
  FactError,
  FactValidationError,
  FactConflictError,
  FactLimitError,
  // Claim/identity helpers
  normalizeClaim,
  claimHash,
  factIdFor,
  factScopeKey,
  sha256Hex,
  canTransitionStatus,
  isTerminalStatus,
  // Validation + construction
  validateFactInput,
  normalizeFactInput,
  validateFactRecord,
  createFactRecord,
} from './model.js'

export {
  createFileFactStore,
  createFactStore,
  FactStoreError,
  factDir,
  factStorePath,
} from './store.js'

export { createFactRegistry } from './registry.js'

export {
  PROMOTION_POLICY,
  PROMOTION_POLICY_VERSION,
  evaluatePromotion,
  validatorIdsFromReport,
} from './promotion.js'

export {
  factIdentity,
  findDuplicate,
  supersedesChain,
  validateSupersedes,
  resolveSupersede,
} from './conflict.js'

export {
  evaluateValidity,
  evaluateFactValidity,
  resolveEvidencePath,
  runGit,
  hashFileSha256,
  statFileInfo,
  VALIDITY_STATUSES,
} from './invalidation.js'

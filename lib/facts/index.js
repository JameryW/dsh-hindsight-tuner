/**
 * Fact Registry public surface (v0.25.0 foundation, extended in v0.27.0).
 *
 * One import for the tool/command wiring: the record model, the durable store,
 * the registry lifecycle, the promotion policy, version-aware invalidation, the
 * v0.27 provenance anchor helpers and the explicit fact -> Hindsight seed
 * bridge. The barrel intentionally exports *functions and constants*, not
 * pre-built singletons: the caller chooses the store directory
 * (`HINDSIGHT_TUNER_FACT_DIR` in tests), the clock (deterministic tests) and the
 * validator registry, because none of those should be global state in a plugin.
 *
 * Nothing in this barrel touches the model context: facts are explicit-only,
 * there is no automatic extraction or injection, and seeding a fact into the
 * bank happens only through the explicit tool/command path.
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

export {
  FACT_ANCHOR_PREFIX,
  FACT_ANCHOR_SUFFIX,
  MAX_ANCHOR_IDS,
  MAX_ANCHOR_SCAN_CHARS,
  isFactId,
  factAnchor,
  extractFactIds,
  stripFactAnchors,
} from './anchor.js'

export {
  FACT_SEED_SCHEMA,
  FACT_SEED_TAGS,
  MAX_SEED_FACTS,
  MAX_SEED_DOC_BYTES,
  MAX_SEED_TOTAL_BYTES,
  factDocumentId,
  renderFactDocument,
  selectSeedableFacts,
  seedVerifiedFacts,
  seedSummary,
  planFactSeed,
  reconcileFactSeeds,
  seedReconcileSummary,
  // v0.32 seed scope guard (the command/tool both refuse multi-project seeds)
  summarizeSeedScopes,
} from './seed.js'

export {
  FACT_SEED_STATE_SCHEMA,
  MAX_SEED_STATE_BANKS,
  MAX_SEED_STATE_ENTRIES,
  seedStatePath,
  bankStateKey,
  emptySeedState,
  readSeedState,
  writeSeedState,
  getBankState,
  setBankState,
  seedStateExists,
} from './seed-state.js'

export {
  FACT_STATS_SCHEMA,
  MAX_REPORTED_PROJECTS,
  MAX_REPORT_ERRORS,
  summarizeFactRegistry,
  summarizeSeedStateForBank,
  summarizeSeedOrphans,
  formatFactRegistryStats,
  MAX_ORPHAN_IDS,
} from './reporting.js'

export {
  PLAN_SCHEMA,
  PLAN_SCHEMA as FACT_PRUNE_PLAN_SCHEMA,
  PRUNE_TERMINAL_STATUSES,
  MAX_PRUNE_LIMIT,
  DEFAULT_OLDER_THAN_DAYS,
  normalizePruneOptions,
  planFactPrune,
  formatFactPruneReport,
} from './pruning.js'

export {
  SCOPE_CONTEXT_SCHEMA,
  MAX_SCOPE_ID_CHARS,
  SCOPE_ENV,
  normalizeProjectId,
  normalizeScopeId,
  normalizeGitRemote,
  resolveGitRemotes,
  resolveGitRemoteUrl,
  resolveScopeContext,
  scopeFromContext,
  formatScopeContext,
} from './scope-context.js'

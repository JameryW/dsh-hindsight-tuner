/**
 * Hindsight memory engine, budget governor, and diagnostics for DeepSeek Harness.
 *
 * `@jameryw/dsh-hindsight-tuner` works standalone as a single plugin (built-in
 * Hindsight v1 REST client + native page/recall/reflect/retain tools + Git
 * seeding) and seamlessly coexists with `@vectorize-io/hindsight-coding-agents`
 * as an outer governance & diagnostic plane when that bundle is also active.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  BANK_SNAPSHOT_FORMAT,
  bootstrapCodingBank,
  buildCodebaseSurvey,
  DEFAULT_DAEMON_PROFILE,
  deleteDocument,
  deletePage,
  ensureBank,
  ensureDaemonAwake,
  exportBankSnapshot,
  fetchBankStats,
  fetchSyncStatus,
  importBankSnapshot,
  listDocuments,
  listOperations,
  listPages,
  readPage,
  recallMemories,
  reflectMemories,
  requestHindsight,
  retainMemories,
  searchPages,
  seedBankFromGit,
  stopLocalDaemon,
  surveyCodebase,
  triggerConsolidation,
} from './lib/http-client.js'
import {
  appliedDrift,
  appliedPaths,
  applyTuning,
  autoTuneEnabled,
  configPath,
  getPath,
  readConfigFile,
  readSyncState,
  redact,
  revertTuning,
  setAutoTune,
  sweepStaleTemps,
  syncStatePath,
  tunerState,
  updateConfigKey,
  writeBankSyncState,
} from './lib/config-file.js'
import {
  bankResolution,
  effectiveConfig,
  effectiveServer,
  findIntegration,
  hotReloadDiagnostics,
  installedBundles,
  legacyToolNames,
  optedOut,
  probeServer,
  projectName,
  summarizeActivity,
} from './lib/diagnostics.js'
import { matchesFactScope } from './lib/facts/seed.js'
import {
  FACT_SEED_TAGS,
  createFactRegistry,
  createFileFactStore,
  evaluateValidity,
  formatFactRegistryStats,
  getBankState,
  readSeedState,
  reconcileFactSeeds,
  seedReconcileSummary,
  seedStatePath,
  seedSummary,
  seedVerifiedFacts,
  formatFactPruneReport,
  formatScopeContext,
  resolveScopeContext,
  scopeFromContext,
  summarizeFactRegistry,
  summarizeSeedOrphans,
  summarizeSeedScopes,
  summarizeSeedStateForBank,
} from './lib/facts/index.js'
import {
  ACCEPTED_INTEGRATION_LINES,
  TESTED_INTEGRATION,
  formatBankStats,
  formatProbe,
  formatRevert,
  formatStatus,
  formatSuggestion,
  formatTune,
  hintFor,
  memoryMetrics,
  originOf,
  staleProcess,
} from './lib/format.js'
import { createGovernor } from './lib/governor.js'
import { DEFAULT_UTILITY_ALPHA, DEFAULT_UTILITY_WEIGHTS } from './lib/governor/utility.js'
import { resolveGitBranchFs, resolveGitHeadFs } from './lib/git-fs.js'
import { DEFAULT_TRACE_MAX_SEGMENTS, summarizeTraceStorage } from './lib/observability/trace.js'
import { isLoopbackUrl } from './lib/local-api.js'
import { buildDashboardSnapshot } from './lib/dashboard.js'
import { buildPreview, formatPreview } from './lib/retrieval/preview.js'
import { flushJournal, record, summarizeTunerJournal } from './lib/log.js'
import {
  createMemoryLane,
  liveTokenProvider,
  recallDeadline,
  redactSecrets,
  reflectToolDeadline,
  registerHindsightTools,
  resolveRetainTags,
  resolveRuntimeTarget,
  wakeTargetDaemon,
} from './lib/memory-lane.js'
import { DEFAULT_SCENARIO_TIERS, SCENARIO_NAMES, SCENARIO_TIER_NAMES } from './lib/scenario.js'
import { countTokens, estimateCalibratedTokens, estimateTokens, loadTokenizer, percentile } from './lib/tokens.js'
import { validateConfig, validateSettings } from './lib/validate.js'
import { DEFAULT_VIEW_CONTEXT_MESSAGES } from './lib/view.js'

const PLUGIN = 'hindsight-tuner'
const ACTIONS = ['status', 'tune', 'revert', 'probe', 'suggest', 'enable', 'disable']
const READ_ACTIONS = ['status', 'probe', 'suggest']
/** The `/hindsight` help line. Kept next to the action list so both grow together. */
export const COMMAND_DESCRIPTION = 'Hindsight memory: status [--json] | stats [--json] | facts [list [--project <id>]|show <id>|stale|stats|scope|prune [--days N] [--confirm]|seed [reconcile|upsert] [--dry-run] [--project <id>] [--all-projects]|seed-status] [--json] | config [key [val]] [--unset] [--dry-run] [--json] | init [--limit N] | sync [--limit N] [--json] | survey [--dry-run] [--json] | docs [query] [--limit N] [--json] | forget <doc_id|page:id> [--json] | consolidate [--json] | ops [status|active] [--limit N] [--json] | export <file> [--json] | import <file> [--json] | daemon [status|start|stop] [--json] | pages [query] [--limit N] | read <page_id|title|path> [--json] | recall <query> [--limit N] | preview <query> [--json] | reflect <query> | retain <note> [--global] | seed [--limit N] | tune [--dry-run] [--overwrite] [--cap N] | revert [--dry-run] | probe | suggest | enable | disable'

export const COMMAND_ACTIONS = [...ACTIONS, 'config', 'init', 'sync', 'survey', 'docs', 'forget', 'consolidate', 'ops', 'export', 'import', 'daemon', 'seed', 'pages', 'read', 'recall', 'reflect', 'retain', 'stats', 'facts', 'preview']

export const TUNER_ENV_KEYS = Object.freeze({
  viewPolicy: 'HINDSIGHT_TUNER_VIEW_POLICY',
  budgetPolicy: 'HINDSIGHT_TUNER_BUDGET_POLICY',
  maxInjectTokens: 'HINDSIGHT_TUNER_MAX_INJECT_TOKENS',
  tokenBudgetMode: 'HINDSIGHT_TUNER_TOKEN_MODE',
  repeatPolicy: 'HINDSIGHT_TUNER_REPEAT_POLICY',
  verifyReminder: 'HINDSIGHT_TUNER_VERIFY_REMINDER',
  memoryLane: 'HINDSIGHT_TUNER_MEMORY_LANE',
  // A tier table is a governor setting an eval arm must be able to pin per arm
  // (A3-T at 800/1400/2400 versus A3 at 800/1600/3000) without editing the
  // shared bundle config: the same override pattern the other keys use.
  budgetTiers: 'HINDSIGHT_TUNER_BUDGET_TIERS',
  // v0.24 bounded adaptive retrieval. All three are bundle-row settings an eval
  // arm pins through the environment, so an A/B leg can compare legacy vs
  // adaptive retrieval (and on/off unified deadlines) without touching the
  // shared config the other legs read.
  retrievalPolicy: 'HINDSIGHT_TUNER_RETRIEVAL_POLICY',
  unifiedDeadline: 'HINDSIGHT_TUNER_UNIFIED_DEADLINE',
  // v0.187 read-ahead: a fact question may read more recall than it injects,
  // because the compiler decides what reaches the model.
  hierarchyReadAhead: 'HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD',
  // v0.189: evidence-admission knobs for the hierarchy compiler. Both ship off.
  hierarchyEvidenceFloorPct: 'HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_FLOOR_PCT',
  hierarchyPageLimit: 'HINDSIGHT_TUNER_HIERARCHY_PAGE_LIMIT',
  hierarchyStructureDetail: 'HINDSIGHT_TUNER_HIERARCHY_STRUCTURE_DETAIL',
  hierarchySummaryTokens: 'HINDSIGHT_TUNER_HIERARCHY_SUMMARY_TOKENS',
  hierarchyEvidenceRank: 'HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_RANK',
  hierarchyEvidenceNegation: 'HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_NEGATION',
  decisionTrace: 'HINDSIGHT_TUNER_DECISION_TRACE',
  // v0.31: retention bound for the decision-trace writer. A long real
  // experiment keeps more attribution evidence than the 5 MB default, and an
  // A/B leg must be able to pin the disk bound through the same arm-env
  // mechanism as every other setting.
  decisionTraceSegments: 'HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS',
  // v0.25 evidence-checked fact registry: explicit-only (no automatic
  // extraction or injection), but an eval or a user profile must be able to pin
  // it off/on through the same arm-env mechanism.
  factRegistry: 'HINDSIGHT_TUNER_FACT_REGISTRY',
  // v0.26 utility context compiler (opt-in `viewPolicy: utility`). Alpha and the
  // six weights are the ablation knobs, so an A3-U eval arm pins them per arm
  // instead of editing the shared config; `HINDSIGHT_TUNER_VIEW_POLICY` already
  // selects the policy itself.
  utilityAlpha: 'HINDSIGHT_TUNER_UTILITY_ALPHA',
  utilityWeights: 'HINDSIGHT_TUNER_UTILITY_WEIGHTS',
})

function envString(env, name) {
  const val = env?.[name]
  return typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined
}

function envBoolean(raw) {
  const lowered = raw.toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(lowered)) return true
  if (['0', 'false', 'no', 'off'].includes(lowered)) return false
  return raw
}

function envInteger(raw) {
  if (/^[+-]?\d+$/.test(raw)) {
    const parsed = Number(raw)
    if (Number.isSafeInteger(parsed)) return parsed
  }
  return raw
}

/**
 * Parse a decimal env override into a number, or keep the raw text.
 *
 * Deliberately stricter than `Number(raw)`: an empty/ambiguous value must reach
 * `validateSettings()` as text so a typo'd ablation parameter is reported rather
 * than silently substituted with the schema default. `1e-1` is allowed because
 * an eval arms file may spell a small alpha that way.
 */
function envNumber(raw) {
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return raw
}

/**
 * Parse `HINDSIGHT_TUNER_UTILITY_WEIGHTS` (JSON object) into a weight map.
 *
 * Returns `null` for undefined, empty, non-object JSON and arrays. The caller
 * keeps the raw text on `null` so `validateSettings()` reports the unparseable
 * override; silently replacing it with the defaults would make a typo'd arm
 * look like a deliberate run. Missing keys are intentionally allowed here —
 * `normalizeConfig` merges them over the defaults, so an arm may pin just the
 * one weight it is ablating.
 *
 * @param {unknown} raw environment value
 * @returns {Record<string, unknown> | null}
 */
export function parseUtilityWeightsEnv(raw) {
  if (raw === null || raw === undefined) return null
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return null
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed
}

/**
 * Parse `HINDSIGHT_TUNER_BUDGET_TIERS` into a tier table.
 *
 * Accepted spellings, all three of which an eval arms file can carry in plain
 * environment text: `800,1400,2400`, `800/1400/2400`, and the JSON object
 * `{"light":800,"normal":1400,"deep":2400}`. Whitespace around the separators is
 * ignored so a shell-quoted value still parses.
 *
 * Returns `null` for undefined, empty or unparseable input — a CSV with two
 * numbers, a partial JSON object, a quoted number, or trailing garbage — so the
 * caller can pass the raw value through instead of silently substituting the
 * schema default. `normalizeConfig` does exactly that: an invalid override must
 * surface in `validateSettings()` (and be reset by `apply()`) rather than quietly
 * leave a typo'd tier table in force for a whole experiment.
 *
 * Syntax only: ordering (`light <= normal <= deep`) and the 1..64000 range stay
 * with `validateSettings()`, the single authority that already reports them.
 *
 * @param {unknown} raw environment value
 * @returns {{light: number, normal: number, deep: number} | null}
 */
export function parseTierEnv(raw) {
  if (raw === null || raw === undefined) return null
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return null
  const names = ['light', 'normal', 'deep']
  if (text.startsWith('{')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    // A partial object is a failed parse, not a prompt for defaults: guessing the
    // missing keys would hide a typo ({"lgiht":800,...}) behind plausible tiers.
    for (const key of Object.keys(parsed)) {
      if (!names.includes(key)) return null
    }
    const tiers = {}
    for (const name of names) {
      const value = parsed[name]
      if (!Number.isInteger(value) || value < 1) return null
      tiers[name] = value
    }
    return tiers
  }
  const parts = text.split(/[,/\s]+/).filter(Boolean)
  if (parts.length !== 3) return null
  const values = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const value = Number(part)
    if (!Number.isSafeInteger(value) || value < 1) return null
    values.push(value)
  }
  return { light: values[0], normal: values[1], deep: values[2] }
}

export const name = PLUGIN

function normalizeScenarioTiers(raw) {
  const tiers = { ...DEFAULT_SCENARIO_TIERS }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [scenarioName, value] of Object.entries(raw)) {
      const scenario = String(scenarioName).toLowerCase()
      const tier = typeof value === 'string' ? value.toLowerCase() : null
      if (SCENARIO_NAMES.includes(scenario) && SCENARIO_TIER_NAMES.includes(tier)) tiers[scenario] = tier
    }
  }
  return tiers
}

/**
 * Normalize plugin settings, applying TUNER_ENV_KEYS overrides over the bundle
 * row. An eval arm pins a governor setting (tier table, view policy, budget
 * policy, ...) through the environment so it does not have to edit the shared
 * config the other arms read.
 *
 * Exported so `scripts/check-config-docs.mjs` can derive the documented schema
 * defaults from the real normalizer instead of a second hand-maintained table.
 *
 * @param {object} input bundle config row
 * @param {object} [env] environment source (defaults to process.env)
 */
export function normalizeConfig(input, env = process.env) {
  const raw = input && typeof input === 'object' ? input : {}
  const envCap = envString(env, TUNER_ENV_KEYS.maxInjectTokens)
  const envBudgetPolicy = envString(env, TUNER_ENV_KEYS.budgetPolicy)
  const envRepeatPolicy = envString(env, TUNER_ENV_KEYS.repeatPolicy)
  const envVerify = envString(env, TUNER_ENV_KEYS.verifyReminder)
  const envViewPolicy = envString(env, TUNER_ENV_KEYS.viewPolicy)
  const envTokenMode = envString(env, TUNER_ENV_KEYS.tokenBudgetMode)
  const envLane = envString(env, TUNER_ENV_KEYS.memoryLane)
  const envTiers = envString(env, TUNER_ENV_KEYS.budgetTiers)
  const envRetrievalPolicy = envString(env, TUNER_ENV_KEYS.retrievalPolicy)
  const envUnifiedDeadline = envString(env, TUNER_ENV_KEYS.unifiedDeadline)
  const envReadAhead = envString(env, TUNER_ENV_KEYS.hierarchyReadAhead)
  const envEvidenceFloor = envString(env, TUNER_ENV_KEYS.hierarchyEvidenceFloorPct)
  const envHierarchyPageLimit = envString(env, TUNER_ENV_KEYS.hierarchyPageLimit)
  const envStructureDetail = envString(env, TUNER_ENV_KEYS.hierarchyStructureDetail)
  const envSummaryTokens = envString(env, TUNER_ENV_KEYS.hierarchySummaryTokens)
  const envEvidenceRank = envString(env, TUNER_ENV_KEYS.hierarchyEvidenceRank)
  const envEvidenceNegation = envString(env, TUNER_ENV_KEYS.hierarchyEvidenceNegation)
  const envDecisionTrace = envString(env, TUNER_ENV_KEYS.decisionTrace)
  const envDecisionTraceSegments = envString(env, TUNER_ENV_KEYS.decisionTraceSegments)
  const envFactRegistry = envString(env, TUNER_ENV_KEYS.factRegistry)
  const envUtilityAlpha = envString(env, TUNER_ENV_KEYS.utilityAlpha)
  const envUtilityWeights = envString(env, TUNER_ENV_KEYS.utilityWeights)

  const rawTiers = raw.budgetTiers
  // An env override wins over the bundle row (same precedence as every other
  // TUNER_ENV_KEYS setting): an eval arm must be able to pin its own tier table
  // without the shared config file moving under the other arms. When the value
  // is unparseable the *raw* text is kept so validateSettings() reports the
  // setting and apply() resets it to the schema default — silently swapping in
  // the default here would make a typo'd override look like a deliberate run.
  const budgetTiers = envTiers !== undefined
    ? (parseTierEnv(envTiers) ?? envTiers)
    : rawTiers === undefined
      ? { light: 800, normal: 1600, deep: 3000 }
      : (rawTiers !== null && typeof rawTiers === 'object' && !Array.isArray(rawTiers))
        ? {
            light: rawTiers.light === undefined ? 800 : rawTiers.light,
            normal: rawTiers.normal === undefined ? 1600 : rawTiers.normal,
            deep: rawTiers.deep === undefined ? 3000 : rawTiers.deep,
          }
        : rawTiers
  const maxInjectRaw = envCap !== undefined ? envInteger(envCap) : raw.maxInjectTokens
  const budgetPolicyRaw = envBudgetPolicy ?? raw.budgetPolicy
  const repeatPolicyRaw = envRepeatPolicy ?? raw.repeatPolicy
  const verifyRaw = envVerify !== undefined ? envBoolean(envVerify) : raw.verifyReminder
  const viewPolicyRaw = envViewPolicy ?? raw.viewPolicy
  const tokenModeRaw = envTokenMode ?? raw.tokenBudgetMode
  const memoryLaneRaw = envLane ?? raw.memoryLane
  const retrievalPolicyRaw = envRetrievalPolicy ?? raw.retrievalPolicy
  const unifiedDeadlineRaw = envUnifiedDeadline !== undefined ? envBoolean(envUnifiedDeadline) : raw.unifiedDeadline
  const readAheadRaw = envReadAhead !== undefined ? envBoolean(envReadAhead) : raw.hierarchyReadAhead
  const evidenceFloorRaw = envEvidenceFloor !== undefined ? envInteger(envEvidenceFloor) : raw.hierarchyEvidenceFloorPct
  const hierarchyPageLimitRaw = envHierarchyPageLimit !== undefined ? envInteger(envHierarchyPageLimit) : raw.hierarchyPageLimit
  const structureDetailRaw = envStructureDetail !== undefined ? envStructureDetail : raw.hierarchyStructureDetail
  const summaryTokensRaw = envSummaryTokens !== undefined ? envInteger(envSummaryTokens) : raw.hierarchySummaryTokens
  const evidenceRankRaw = envEvidenceRank ?? raw.hierarchyEvidenceRank
  const evidenceNegationRaw = envEvidenceNegation !== undefined ? envBoolean(envEvidenceNegation) : raw.hierarchyEvidenceNegation
  const decisionTraceRaw = envDecisionTrace !== undefined ? envBoolean(envDecisionTrace) : raw.decisionTrace
  // Same "keep the raw value" rule as budgetTiers/utilityAlpha: an invalid
  // override must stay visible to validateSettings() and be reset by apply(),
  // never silently replaced by the writer default mid-experiment.
  const decisionTraceSegmentsRaw = envDecisionTraceSegments !== undefined
    ? envInteger(envDecisionTraceSegments)
    : raw.decisionTraceSegments
  const factRegistryRaw = envFactRegistry !== undefined ? envBoolean(envFactRegistry) : raw.factRegistry
  // Same precedence and "keep the raw value" rule as budgetTiers: a broken
  // ablation override must stay visible to validateSettings() and be reset by
  // apply(), never silently replaced by the schema default mid-experiment.
  const utilityAlphaRaw = envUtilityAlpha !== undefined ? envNumber(envUtilityAlpha) : raw.utilityAlpha
  const utilityWeightsRaw = envUtilityWeights !== undefined
    ? (parseUtilityWeightsEnv(envUtilityWeights) ?? envUtilityWeights)
    : raw.utilityWeights

  return {
    autoTune: raw.autoTune !== false,
    overwrite: raw.overwrite === true,
    maxInjectTokens: maxInjectRaw === undefined ? 3000 : maxInjectRaw,
    autoInject: raw.autoInject === undefined ? 'pages' : raw.autoInject,
    injectTimeoutMs: raw.injectTimeoutMs === undefined ? 7000 : raw.injectTimeoutMs,
    observationScopes: raw.observationScopes === undefined ? 'per_source' : raw.observationScopes,
    recallMaxTokens: raw.recallMaxTokens === undefined ? 2000 : raw.recallMaxTokens,
    sourceKind: raw.sourceKind === undefined ? 'plugin:hindsight' : raw.sourceKind,
    budgetPolicy: budgetPolicyRaw === undefined
      ? 'off'
      : (typeof budgetPolicyRaw === 'string' ? budgetPolicyRaw.toLowerCase() : budgetPolicyRaw),
    budgetTiers,
    scenarioTiers: raw.scenarioTiers,
    repeatPolicy: repeatPolicyRaw === undefined
      ? 'inject'
      : (typeof repeatPolicyRaw === 'string' ? repeatPolicyRaw.toLowerCase() : repeatPolicyRaw),
    repeatThreshold: raw.repeatThreshold === undefined ? 0.9 : raw.repeatThreshold,
    verifyReminder: verifyRaw === undefined ? false : verifyRaw,
    // v0.24 retrieval policy. `legacy` is the only model-visible-safe default:
    // the unified deadline is allowed on by default because it can only clip a
    // read (never extend it), while layered retrieval changes which reads happen
    // and therefore stays opt-in until an eval arm proves it.
    retrievalPolicy: retrievalPolicyRaw === undefined
      ? 'legacy'
      : (typeof retrievalPolicyRaw === 'string' ? retrievalPolicyRaw.trim().toLowerCase() : retrievalPolicyRaw),
    unifiedDeadline: unifiedDeadlineRaw === undefined ? true : unifiedDeadlineRaw,
    // With the floor and slim structure in place, a doubled fact read adds ~25%
    // delivered evidence at the normal/deep ceilings on the live bank and stays
    // 9/9 on the ten-task needle set; negation-aware admission covers the light
    // ceiling where read-ahead alone missed one task (see eval/README.md).
    hierarchyReadAhead: readAheadRaw === undefined ? true : readAheadRaw,
    // 15% is the measured knee: it multiplies delivered evidence 2.4-3.3x at the
    // normal/deep ceilings while paths and summaries lose under 10% (see
    // eval/README.md). The hierarchy view is opt-in, so this only shapes turns
    // that already asked for the tree.
    hierarchyEvidenceFloorPct: evidenceFloorRaw === undefined ? 15 : evidenceFloorRaw,
    // Two pages carry the answer in the live bank while five cost 26% more payload
    // for no extra evidence (see eval/README.md). Only the hierarchy branch reads
    // fewer; the legacy pages mode keeps its configured limit.
    hierarchyPageLimit: hierarchyPageLimitRaw === undefined ? 2 : hierarchyPageLimitRaw,
    // Slim keeps the labels and ancestor paths but caps leaf summaries at one
    // short line; on the live bank that frees enough room for 15 delivered
    // evidence lines instead of 2 at 2,400 tokens (see eval/README.md).
    hierarchyStructureDetail: structureDetailRaw === undefined
      ? 'slim'
      : (typeof structureDetailRaw === 'string' ? structureDetailRaw.trim().toLowerCase() : structureDetailRaw),
    // Slim caps each prose summary at this many tokens. 40 keeps readable context;
    // 25 or 15 add ~1.2-1.4 evidence lines at the deep ceiling (see eval/README.md).
    hierarchySummaryTokens: summaryTokensRaw === undefined ? 40 : summaryTokensRaw,
    hierarchyEvidenceRank: evidenceRankRaw === undefined
      ? 'overlap'
      : (typeof evidenceRankRaw === 'string' ? evidenceRankRaw.trim().toLowerCase() : evidenceRankRaw),
    // Off-by-default no longer: paired with read-ahead it keeps the light ceiling
    // at 9/9 and demotes retired/canary near-duplicates. It only re-ranks lines,
    // never drops them.
    hierarchyEvidenceNegation: evidenceNegationRaw === undefined ? true : evidenceNegationRaw,
    // Consumed by the memory-view / decision-trace workstream (PR-12); the lane
    // only normalizes and validates it here so both features ship one config
    // surface instead of two competing spellings.
    decisionTrace: decisionTraceRaw === undefined ? true : decisionTraceRaw,
    // v0.31 decision-trace retention: rotated 1 MB segments the writer keeps.
    // The trace writer clamps this to 1..10 and owns the default, so the schema
    // default is imported instead of duplicated here; validation reports an
    // out-of-range value and apply() resets it (same pattern as the other
    // numeric settings) so an experiment never runs with a silently changed
    // retention bound.
    decisionTraceSegments: decisionTraceSegmentsRaw === undefined
      ? DEFAULT_TRACE_MAX_SEGMENTS
      : decisionTraceSegmentsRaw,
    // v0.25 evidence-checked facts. On by default because the registry writes
    // only when the user/agent explicitly adds or verifies a fact: it never
    // extracts, promotes or injects anything automatically. It is a governance
    // metadata layer, not a new memory source.
    factRegistry: factRegistryRaw === undefined ? true : factRegistryRaw,
    // A cross-project preference block is evidence from other repositories, not
    // this project's rules, so it gets both a hard ceiling and a share of the
    // turn's tier budget: a global bank must never crowd out project recall.
    globalBankMaxTokens: raw.globalBankMaxTokens === undefined ? 600 : raw.globalBankMaxTokens,
    globalBankMaxSharePct: raw.globalBankMaxSharePct === undefined ? 20 : raw.globalBankMaxSharePct,
    viewPolicy: viewPolicyRaw === undefined
      ? 'truncate'
      : (typeof viewPolicyRaw === 'string' ? viewPolicyRaw.toLowerCase() : viewPolicyRaw),
    // v0.26 utility context compiler (opt-in through `viewPolicy: 'utility'`).
    // Alpha and the six weights are the ablation parameters; a partial object is
    // merged over the defaults so an arm can pin only one weight, while unknown
    // keys stay visible for validateSettings() to report.
    utilityAlpha: utilityAlphaRaw === undefined ? DEFAULT_UTILITY_ALPHA : utilityAlphaRaw,
    utilityWeights: utilityWeightsRaw === undefined
      ? { ...DEFAULT_UTILITY_WEIGHTS }
      : (utilityWeightsRaw !== null && typeof utilityWeightsRaw === 'object' && !Array.isArray(utilityWeightsRaw)
          ? { ...DEFAULT_UTILITY_WEIGHTS, ...utilityWeightsRaw }
          : utilityWeightsRaw),
    viewContextMessages: raw.viewContextMessages === undefined ? DEFAULT_VIEW_CONTEXT_MESSAGES : raw.viewContextMessages,
    tokenBudgetMode: tokenModeRaw === undefined
      ? 'fast'
      : (typeof tokenModeRaw === 'string' ? tokenModeRaw.toLowerCase() : tokenModeRaw),
    allowAgentWrites: raw.allowAgentWrites === true,
    // Standalone / single-plugin controls:
    memoryLane: memoryLaneRaw === undefined
      ? 'auto'
      : (typeof memoryLaneRaw === 'string' ? memoryLaneRaw.toLowerCase() : memoryLaneRaw),
    builtinTools: raw.builtinTools === undefined
      ? 'auto'
      : (typeof raw.builtinTools === 'string' ? raw.builtinTools.toLowerCase() : raw.builtinTools),
    allowMemoryRetain: raw.allowMemoryRetain === undefined ? true : raw.allowMemoryRetain,
    // Session retains are queued in a durable outbox before dispatch: a process
    // kill or an HTTP timeout must not lose a memory that was already composed.
    // `false` restores the pre-0.23 in-process queue (kept as an escape hatch for
    // read-only homes and for A/B evidence that wants the old path).
    retainOutbox: raw.retainOutbox === undefined ? true : raw.retainOutbox,
    retainOutboxMaxRetries: raw.retainOutboxMaxRetries === undefined ? 5 : raw.retainOutboxMaxRetries,
    autoSeed: raw.autoSeed === undefined ? false : raw.autoSeed,
    // Seeded pages are only kept fresh when the bank carries a trigger. Let the
    // bundle row (or the shared config) name one; unset keeps the server default.
    pageTriggerType: typeof raw.pageTriggerType === 'string' && raw.pageTriggerType.trim()
      ? raw.pageTriggerType.trim().toLowerCase()
      : undefined,
    pageTriggerCron: typeof raw.pageTriggerCron === 'string' && raw.pageTriggerCron.trim()
      ? raw.pageTriggerCron.trim()
      : undefined,
    // Warm a stopped local daemon as soon as a session opens, so the first
    // turn is less likely to pay the 15-20s cold-start cost.
    prewarmDaemon: raw.prewarmDaemon === true,
  }
}

function resolveActiveLane(settings, integration) {
  if (settings.memoryLane === 'off') return 'off'
  if (settings.memoryLane === 'builtin') return 'builtin'
  const resolved = integration === undefined ? findIntegration() : integration
  const externalActive = Boolean(resolved?.installed && resolved?.enabled !== false)
  if (settings.memoryLane === 'external') return externalActive ? 'external' : 'missing-external'
  return externalActive ? 'external' : 'builtin'
}

function integrationCompatibility(integration) {
  if (!integration.installed) return null
  const version = integration.version
  const match = version ? /^(\d+)\.(\d+)/.exec(version) : null
  const line = match ? `${match[1]}.${match[2]}` : null
  const status = line === null
    ? 'unknown'
    : line === TESTED_INTEGRATION.line
      ? 'tested'
      : ACCEPTED_INTEGRATION_LINES.includes(line)
        ? 'accepted'
        : 'untested'
  return {
    version,
    tested: TESTED_INTEGRATION.version,
    line,
    status,
    accepted: ACCEPTED_INTEGRATION_LINES,
    compatible: line === null ? null : status === 'tested' || status === 'accepted',
  }
}

function numberOrNull(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** Compact view of the bank's operational counters (`/stats`). */
function summarizeHealth(stats) {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null
  return {
    nodes: numberOrNull(stats.total_nodes),
    documents: numberOrNull(stats.total_documents),
    operations: {
      failed: numberOrNull(stats.failed_operations),
      pending: numberOrNull(stats.pending_operations),
    },
    consolidation: {
      pending: numberOrNull(stats.pending_consolidation),
      failed: numberOrNull(stats.failed_consolidation),
    },
    pausedMentalModels: numberOrNull(stats.paused_mental_models),
    lastWriteAt: typeof stats.last_memory_write_at === 'string' ? stats.last_memory_write_at : null,
  }
}

async function buildStatus(settings, stats, governor, cwd = process.cwd(), sessionId = null, { skipProbe = false } = {}) {
  const target = resolveRuntimeTarget(cwd)
  const { file, project, resolution, layers, effective, isOptedOut, server } = target
  const integration = findIntegration()
  const activeLane = resolveActiveLane(settings, integration)
  const bundles = installedBundles()

  const shouldProbe = !skipProbe && !server.disabled && activeLane !== 'missing-external' && activeLane !== 'off'
  const probe = shouldProbe
    ? await probeServer({
        apiUrl: server.apiUrl,
        apiToken: server.token,
        bankId: resolution.bank,
        timeoutMs: 4000,
      })
    : null
  // A reachable daemon says nothing about the bank behind it: extraction can be
  // failing and consolidation can be backed up for days while `/health` stays
  // green. Surface the server's own counters next to the probe.
  const bankStats = shouldProbe && probe?.ok
    ? await fetchBankStats({
        apiUrl: server.apiUrl,
        apiToken: server.token,
        bankId: resolution.bank,
        timeoutMs: 2500,
      }).catch(() => null)
    : null

  const session = governor.session(sessionId)
  const ratios = stats.ratios ?? []
  const expectedOrigin = originOf(server.apiUrl)
  const charRatio = stats.totalChars > 0 ? Math.round((stats.totalTokens / stats.totalChars) * 100) / 100 : null
  const usableRatio = Number.isFinite(charRatio) && charRatio >= 0.22 && charRatio <= 1.10
  const activity = summarizeActivity({
    expectedOrigin,
    harness: 'dsh',
    tokenRatio: usableRatio ? charRatio : null,
    // `activity.insights` reads the plugin's own tuner journal, which is shared
    // across repositories in one DSH_HOME: filter it to this repository's bank
    // so status never reports another project's retrieval/view/fact activity.
    // The integration-diagnostic counters above intentionally stay unscoped.
    bank: resolution.bank,
  })
  const history = summarizeTunerJournal({ windowHours: 24, bank: resolution.bank })
  const rawSync = readSyncState().banks[resolution.bank]
  const sync = rawSync
    ? {
        lastGitSha: rawSync.lastGitSha ?? null,
        lastSurveyAt: rawSync.lastSurveyAt ?? null,
        commitsSinceSurvey: rawSync.commitsSinceSurvey ?? 0,
        updatedAt: rawSync.updatedAt ?? null,
      }
    : null
  const lastInjectAt = activity.lastInject?.ts ? Date.parse(activity.lastInject.ts) : Number.NaN
  const injectSinceBoot = Number.isFinite(lastInjectAt) && Number.isFinite(stats.activatedAt) && lastInjectAt >= stats.activatedAt

  // Fact-registry headroom is a local, claim-free observation: a bounded
  // 500-fact store plus the local seed bookkeeping for this bank. A corrupt
  // store suppresses the block instead of failing status.
  let factStatus = null
  if (settings.factRegistry !== false) {
    try {
      const factStore = createFileFactStore()
      const factRegistry = createFactRegistry({ store: factStore })
      const factSnapshot = factRegistry.snapshot()
      const seedState = readSeedState({ path: seedStatePath() })
      const seedSummary = summarizeSeedStateForBank(seedState, resolution.bank)
      const seedOrphans = summarizeSeedOrphans(seedState, resolution.bank, factSnapshot)
      factStatus = {
        registry: summarizeFactRegistry(factSnapshot, { branch: resolveGitBranchFs(cwd) }),
        seed: {
          ...seedSummary,
          orphaned: seedOrphans.orphaned,
          degraded: seedOrphans.degraded,
        },
      }
    } catch {
      factStatus = null
    }
  }

  const status = {
    file: { path: file.path, kind: file.kind, error: file.error ?? null },
    integration,
    lane: {
      active: activeLane,
      configured: settings.memoryLane,
      tools: settings.builtinTools === true || (settings.builtinTools === 'auto' && activeLane === 'builtin'),
      retain: settings.allowMemoryRetain !== false,
    },
    compat: integrationCompatibility(integration),
    runtime: hotReloadDiagnostics(null),
    server: {
      mode: server.mode,
      apiUrl: server.apiUrl,
      disabled: server.disabled,
      disabledReason: server.disabled
        ? (isOptedOut ? 'optInOnly excludes this directory' : 'disabled is set in the effective config')
        : null,
      tokenSet: server.tokenSet,
      tokenSource: server.tokenSource,
    },
    bank: resolution.bank,
    bankSource: resolution.source,
    bankBase: resolution.base ?? null,
    health: bankStats?.ok ? summarizeHealth(bankStats.stats) : null,
    project,
    bundles: bundles.bundles,
    bundleProfile: bundles.profile,
    bundleRoots: bundles.roots,
    legacyTools: legacyToolNames(bundles.roots),
    sources: { ...stats.sources },
    // Filesystem observation of the decision-trace store (not row content):
    // the configured segment count is the writer's real retention, so status
    // reports the same bound instead of the summary's inspection cap.
    trace: {
      enabled: settings.decisionTrace !== false,
      ...summarizeTraceStorage({ maxSegments: settings.decisionTraceSegments ?? DEFAULT_TRACE_MAX_SEGMENTS }),
    },
    facts: factStatus,
    stackTurns: stats.stackTurns,
    lastStack: stats.lastStack,
    autoTune: autoTuneEnabled(),
    tuneError: stats.lastTuneError ?? null,
    settingsIssues: settings.issues ?? [],
    configIssues: validateConfig(effective),
    tokens: {
      mode: stats.tokenizer?.mode ?? settings.tokenBudgetMode,
      name: stats.tokenizer?.name ?? null,
      ready: stats.tokenizer?.ready ?? false,
      p50: percentile(ratios, 50),
      p95: percentile(ratios, 95),
      samples: ratios.length,
    },
    preset: {
      autoInject: getPath(file.config, 'autoInject') ?? null,
      injectTimeoutMs: getPath(file.config, 'injectTimeoutMs') ?? null,
      observationScopes: getPath(file.config, 'observationScopes') ?? null,
      recallMaxTokens: getPath(file.config, 'recallOptions.max_tokens') ?? null,
    },
    effective: {
      autoInject: effective.autoInject ?? null,
      injectTimeoutMs: effective.injectTimeoutMs ?? null,
      observationScopes: effective.observationScopes ?? null,
      recallMaxTokens: getPath(effective, 'recallOptions.max_tokens') ?? null,
      pageSearchLimit: effective.pageSearchLimit ?? null,
    },
    layers: { env: layers.envKeys, harness: layers.harnessKeys, sections: layers.sections },
    desired: {
      autoInject: settings.autoInject,
      injectTimeoutMs: settings.injectTimeoutMs,
      observationScopes: settings.observationScopes,
      recallMaxTokens: settings.recallMaxTokens,
    },
    applied: appliedPaths(),
    appliedDrift: appliedDrift(file.config),
    budget: {
      cap: settings.maxInjectTokens,
      policy: settings.budgetPolicy,
      tiers: settings.budgetTiers,
      tier: stats.lastTier,
      tierCounts: { ...stats.tiers },
      scenarioTiers: settings.scenarioTiers,
      scenarios: { ...stats.scenarios },
      lastScenario: stats.lastScenario,
      repeatPolicy: settings.repeatPolicy,
      repeatThreshold: settings.repeatThreshold,
      verifyReminder: settings.verifyReminder,
      repeatSkips: stats.repeatSkips,
      savedTokens: stats.savedTokens,
      reentered: stats.reentered,
      deltas: stats.deltas,
      deltaSaved: stats.deltaSaved,
      viewPolicy: settings.viewPolicy,
      viewContextMessages: settings.viewContextMessages,
      viewTurns: stats.viewTurns,
      viewKept: stats.viewKept,
      viewOmitted: stats.viewOmitted,
      // Cross-project preference block: what this profile asked the shared-bank
      // block to spend, and what the governor actually had to cut from it.
      globalPrefCapped: stats.globalPrefCapped ?? 0,
      globalPrefSavedTokens: stats.globalPrefSavedTokens ?? 0,
      trimmedTokens: stats.trimmedTokens,
      charRatio,
      lastRepeat: stats.lastRepeat,
      preSteps: stats.preSteps,
      prestepErrors: stats.prestepErrors,
      injectSinceBoot,
      turns: stats.turns,
      seen: stats.seen,
      lastTurnTokens: stats.lastTurnTokens,
      maxTurnTokens: stats.maxTurnTokens,
      capped: stats.capped,
      dropped: stats.dropped,
      last: stats.last,
      session: session
        ? {
            turns: session.turns,
            snapshot: session.snapshot ?? 0,
            last: session.last,
            max: session.max,
            tokens: session.tokens,
            injected: session.injected ?? 0,
            lastInjected: session.lastInjected ?? session.last,
            tier: session.tier ?? null,
            scenario: session.scenario ?? null,
            capped: session.capped,
            dropped: session.dropped,
            skipped: session.skipped,
            trimmedTokens: session.trimmedTokens,
            reentered: session.reentered ?? 0,
            deltas: session.deltas ?? 0,
          }
        : null,
    },
    // The cross-project preference bank is a separate memory surface with its
    // own ceiling and share; reporting them next to the turn budget keeps the
    // JSON self-describing without moving any existing field. The bank id and
    // recall switch come from the shared config (the only place that enables the
    // feature), so status can stay silent when no global bank is configured
    // instead of advertising ceilings for a bank that does not exist.
    injection: {
      globalPref: {
        maxTokens: settings.globalBankMaxTokens,
        maxSharePct: settings.globalBankMaxSharePct,
        bank: typeof effective.globalBankId === 'string' && effective.globalBankId.trim()
          ? effective.globalBankId.trim()
          : null,
        recall: typeof effective.globalBankId === 'string' && effective.globalBankId.trim()
          ? effective.globalBankRecall !== false
          : false,
      },
    },
    probe,
    sync,
    activity,
    history,
    memory: memoryMetrics(activity, history, activeLane),
  }
  status.stale = staleProcess(status)
  status.hint = hintFor(status)
  return status
}

export function apply(ctx, rawConfig) {
  const settings = normalizeConfig(rawConfig)
  const checked = validateSettings(settings)
  settings.issues = checked.issues
  settings.preset = checked.preset
  const issueFields = new Set(settings.issues.map((issue) => issue.field))
  if (issueFields.has('autoInject')) settings.autoInject = 'pages'
  if (issueFields.has('injectTimeoutMs')) settings.injectTimeoutMs = 7000
  if (issueFields.has('observationScopes')) settings.observationScopes = 'per_source'
  if (issueFields.has('recallMaxTokens')) settings.recallMaxTokens = 2000
  if (issueFields.has('maxInjectTokens')) settings.maxInjectTokens = 3000
  if (issueFields.has('sourceKind')) settings.sourceKind = 'plugin:hindsight'
  if (issueFields.has('tokenBudgetMode')) settings.tokenBudgetMode = 'fast'
  if (issueFields.has('budgetPolicy')) settings.budgetPolicy = 'off'
  if (issueFields.has('budgetTiers')) settings.budgetTiers = { light: 800, normal: 1600, deep: 3000 }
  if (issueFields.has('repeatPolicy')) settings.repeatPolicy = 'inject'
  if (issueFields.has('repeatThreshold')) settings.repeatThreshold = 0.9
  if (issueFields.has('verifyReminder')) settings.verifyReminder = false
  if (issueFields.has('retrievalPolicy')) settings.retrievalPolicy = 'legacy'
  if (issueFields.has('unifiedDeadline')) settings.unifiedDeadline = true
  if (issueFields.has('hierarchyReadAhead')) settings.hierarchyReadAhead = false
  if (issueFields.has('hierarchyEvidenceFloorPct')) settings.hierarchyEvidenceFloorPct = 0
  if (issueFields.has('hierarchyEvidenceRank')) settings.hierarchyEvidenceRank = 'overlap'
  if (issueFields.has('hierarchyEvidenceNegation')) settings.hierarchyEvidenceNegation = false
  if (issueFields.has('decisionTrace')) settings.decisionTrace = true
  if (issueFields.has('decisionTraceSegments')) settings.decisionTraceSegments = DEFAULT_TRACE_MAX_SEGMENTS
  if (issueFields.has('factRegistry')) settings.factRegistry = true
  if (issueFields.has('globalBankMaxTokens')) settings.globalBankMaxTokens = 600
  if (issueFields.has('globalBankMaxSharePct')) settings.globalBankMaxSharePct = 20
  if (issueFields.has('viewPolicy')) settings.viewPolicy = 'truncate'
  if (issueFields.has('utilityAlpha')) settings.utilityAlpha = DEFAULT_UTILITY_ALPHA
  if (issueFields.has('utilityWeights')) settings.utilityWeights = { ...DEFAULT_UTILITY_WEIGHTS }
  if (issueFields.has('viewContextMessages')) settings.viewContextMessages = DEFAULT_VIEW_CONTEXT_MESSAGES
  if (issueFields.has('memoryLane')) settings.memoryLane = 'auto'
  if (issueFields.has('builtinTools')) settings.builtinTools = 'auto'
  if (issueFields.has('allowMemoryRetain')) settings.allowMemoryRetain = true
  if (issueFields.has('retainOutbox')) settings.retainOutbox = true
  if (issueFields.has('retainOutboxMaxRetries')) settings.retainOutboxMaxRetries = 5
  if (issueFields.has('autoSeed')) settings.autoSeed = false
  settings.scenarioTiers = normalizeScenarioTiers(settings.scenarioTiers)

  try {
    sweepStaleTemps(configPath())
    sweepStaleTemps(tunerState().path)
    sweepStaleTemps(syncStatePath())
  } catch {
    // Housekeeping must never fail plugin activation.
  }

  const stats = {
    activatedAt: Date.now(),
    preSteps: 0,
    prestepErrors: 0,
    turns: 0,
    seen: 0,
    lastTurnTokens: 0,
    maxTurnTokens: 0,
    capped: 0,
    dropped: 0,
    stackTurns: 0,
    lastStack: null,
    last: null,
    sources: {},
    tiers: { light: 0, normal: 0, deep: 0 },
    lastTier: null,
    scenarios: {},
    lastScenario: null,
    repeatSkips: 0,
    savedTokens: 0,
    reentered: 0,
    deltas: 0,
    deltaSaved: 0,
    viewTurns: 0,
    viewKept: 0,
    viewOmitted: 0,
    globalPrefCapped: 0,
    globalPrefSavedTokens: 0,
    trimmedTokens: 0,
    totalChars: 0,
    totalTokens: 0,
    lastRepeat: 0,
    ratios: [],
    lastTuneError: null,
    tokenizer: {
      mode: settings.tokenBudgetMode,
      name: settings.tokenBudgetMode === 'calibrated' ? 'built-in calibrated BPE' : null,
      ready: settings.tokenBudgetMode === 'fast' || settings.tokenBudgetMode === 'calibrated',
    },
  }

  let tokenizer = null
  if (settings.tokenBudgetMode === 'accurate') {
    loadTokenizer()
      .then((loaded) => {
        tokenizer = loaded
        stats.tokenizer = { mode: 'accurate', name: loaded?.name ?? null, ready: Boolean(loaded) }
        record({ event: 'tokenizer', mode: 'accurate', name: loaded?.name ?? null })
      })
      .catch(() => { /* the estimate still applies */ })
  }

  const fastCounter = settings.tokenBudgetMode === 'fast'
    ? estimateTokens
    : settings.tokenBudgetMode === 'calibrated'
      ? estimateCalibratedTokens
      : null
  const meter = {
    mode: settings.tokenBudgetMode,
    fastCount: fastCounter,
    measure(text) {
      const counted = countTokens(text, { mode: settings.tokenBudgetMode, encode: tokenizer?.encode })
      if ((settings.tokenBudgetMode === 'accurate' || settings.tokenBudgetMode === 'calibrated') && counted.exact) {
        const fast = estimateTokens(text)
        if (fast > 0) stats.ratios.push(counted.tokens / fast)
        while (stats.ratios.length > 200) stats.ratios.shift()
      }
      return counted.tokens
    },
    count(text) {
      if (fastCounter) return fastCounter(text)
      return countTokens(text, { mode: settings.tokenBudgetMode, encode: tokenizer?.encode }).tokens
    },
  }

  const preset = settings.preset ?? []
  let tuning = null
  let disposePreStep = null
  let disposed = false

  function ensureTuned() {
    if (tuning) return tuning
    tuning = (async () => {
      if (!settings.autoTune) return { skipped: true, reason: 'autoTune is off' }
      if (!autoTuneEnabled()) {
        record({ event: 'tune_skipped', reason: 'persisted opt-out' })
        return { skipped: true, reason: 'auto-tune is off (persisted; /hindsight enable)' }
      }
      try {
        const result = applyTuning({ preset, overwrite: settings.overwrite })
        stats.lastTuneError = null
        record({ event: 'tune_applied', changed: result.changed.map((change) => change.path) })
        return result
      } catch (error) {
        const message = String(error?.message ?? error)
        stats.lastTuneError = message
        record({ event: 'tune_failed', error: message })
        return { error: message }
      }
    })()
    return tuning
  }

  const memoryLane = createMemoryLane(settings)

  function maybeRetainSession(payload) {
    if (disposed || settings.allowMemoryRetain === false) return
    const agent = payload?.agent ?? payload
    if (!agent?.session || agent.session?.header?.origin === 'subagent') return
    memoryLane.retainSessionTurns(agent, {
      shouldRetain: () => resolveActiveLane(settings) === 'builtin',
    })
  }

  const governor = createGovernor(settings, stats, meter, {
    onBeforeStep(payload) {
      if (settings.autoTune && !tuning && payload?.agent?.session?.header?.origin !== 'subagent') {
        ensureTuned().catch(() => {})
      }
      maybeRetainSession(payload)
    },
    fetchRecall(context) {
      if (resolveActiveLane(settings) !== 'builtin') return null
      return memoryLane.fetchTurnRecall(context)
    },
  })

  function attachPreStep() {
    if (disposed) return
    try { disposePreStep?.() } catch { /* already gone */ }
    disposePreStep = ctx.on('agent/pre-step', governor.onPreStep, { prepend: true })
  }

  attachPreStep()

  const disposeAgents = typeof ctx.inject === 'function'
    ? ctx.inject(['agents'], () => {
        attachPreStep()
      })
    : null

  function attachDashboardRoute() {
    if (typeof ctx.inject !== 'function') return null
    return ctx.inject(['webServer', 'connection'], (webCtx) => {
      const server = webCtx?.webServer
      if (!server || typeof server.register !== 'function') return
      // The browser half fetches this same-origin route because the local
      // daemon does not send CORS headers. Keep it read-only and secret-free.
      webCtx.effect(() => server.register({
        kind: 'exact',
        path: '/api/hindsight-tuner/snapshot',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.statusCode = 405
            res.setHeader('allow', 'GET')
            res.end()
            return
          }
          if (rejectUnauthenticated(webCtx, req, res)) return
          const url = new URL(String(req.url), 'http://localhost')
          const cwd = url.searchParams.get('cwd')
            || sessionCwd(webCtx, url.searchParams.get('sessionId'))
            || latestSessionCwd(webCtx)
            || process.cwd()
          const sessionId = url.searchParams.get('sessionId')
          try {
            const snapshot = await buildDashboardSnapshot({
              cwd,
              sessionId,
              settings,
              runtime: {
                session: sessionId && typeof governor.session === 'function' ? governor.session(sessionId) : null,
                process: stats,
              },
            })
            sendJson(res, 200, snapshot)
          } catch (error) {
            sendJson(res, 500, {
              ok: false,
              generatedAt: new Date().toISOString(),
              error: String(error?.message ?? error).slice(0, 300),
            })
          }
        },
      }), 'hindsight-tuner: GET /api/hindsight-tuner/snapshot')
      webCtx.effect(() => server.register({
        kind: 'exact',
        path: '/api/hindsight-tuner/page',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            res.statusCode = 405
            res.setHeader('allow', 'GET')
            res.end()
            return
          }
          if (rejectUnauthenticated(webCtx, req, res)) return
          const url = new URL(String(req.url), 'http://localhost')
          const pageId = url.searchParams.get('id')
          if (typeof pageId !== 'string' || pageId === '' || pageId.length > 200) {
            sendJson(res, 400, { ok: false, error: 'a page id is required' })
            return
          }
          const cwd = url.searchParams.get('cwd')
            || sessionCwd(webCtx, url.searchParams.get('sessionId'))
            || latestSessionCwd(webCtx)
            || process.cwd()
          try {
            const target = resolveRuntimeTarget(cwd)
            if (target.server.disabled) {
              sendJson(res, 200, { ok: false, id: pageId, error: 'Hindsight is disabled for this workspace' })
              return
            }
            const page = await readPage({
              apiUrl: target.server.apiUrl,
              apiToken: target.server.token,
              bankId: target.resolution.bank,
              pageId,
              timeoutMs: 5000,
            })
            const body = typeof page.content === 'string' ? page.content.slice(0, 20000) : ''
            sendJson(res, page.ok ? 200 : (page.status === 404 ? 404 : 502), {
              ok: page.ok,
              id: page.id || pageId,
              name: page.name ?? '',
              description: page.description ?? '',
              stale: page.isStale === true,
              body,
              truncated: typeof page.content === 'string' && page.content.length > body.length,
              error: page.ok ? null : (page.error ?? 'page unavailable'),
            })
          } catch (error) {
            sendJson(res, 500, {
              ok: false,
              id: pageId,
              error: String(error?.message ?? error).slice(0, 300),
            })
          }
        },
      }), 'hindsight-tuner: GET /api/hindsight-tuner/page')
    })
  }

  function rejectUnauthenticated(webCtx, req, res) {
    try {
      const connection = webCtx.connection ?? Reflect.get(webCtx, 'connection') ?? Reflect.get(ctx, 'connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection(req)
        if (rejection !== undefined) {
          res.statusCode = rejection
          res.end()
          return true
        }
        return false
      }
    } catch { /* fall through to the loopback check */ }
    const address = req.socket?.remoteAddress
    if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return false
    res.statusCode = 403
    res.end()
    return true
  }

  function sessionCwd(webCtx, sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    try {
      const sessions = Reflect.get(webCtx, 'sessions') ?? Reflect.get(ctx, 'sessions')
      const session = sessions?.get?.(sessionId)
      const cwd = session?.header?.cwd ?? session?.cwd
      return typeof cwd === 'string' && cwd !== '' ? cwd : null
    } catch {
      return null
    }
  }

  function latestSessionCwd(webCtx) {
    try {
      const sessions = Reflect.get(webCtx, 'sessions') ?? Reflect.get(ctx, 'sessions')
      const snapshot = sessions?.list?.getSnapshot?.()
      const rows = snapshot?.byId && typeof snapshot.byId === 'object'
        ? Object.values(snapshot.byId)
        : []
      const latest = rows
        .filter((row) => row && typeof row.cwd === 'string' && row.cwd !== '')
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0]
      return latest?.cwd ?? null
    } catch {
      return null
    }
  }

  function sendJson(res, status, payload) {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(payload))
  }

  const disposeDashboard = attachDashboardRoute()

  function prewarmDaemon(agent) {
    if (settings.prewarmDaemon !== true || resolveActiveLane(settings) !== 'builtin') return
    const cwd = agent?.session?.header?.cwd
    if (!cwd) return
    let target
    try {
      target = resolveRuntimeTarget(cwd)
    } catch {
      return
    }
    if (target.server.disabled || target.server.mode !== 'daemon') return
    const options = {
      apiUrl: target.server.apiUrl,
      apiToken: target.server.token,
      apiPort: target.effective?.apiPort ?? 9077,
      daemonIdleTimeout: target.effective?.daemonIdleTimeout,
      daemonProfile: target.effective?.daemonProfile,
      embedPackagePath: target.effective?.embedPackagePath ?? process.env.HINDSIGHT_EMBED_PACKAGE_PATH,
      embedVersion: target.effective?.embedVersion ?? process.env.HINDSIGHT_EMBED_VERSION,
      waitMs: 800,
    }
    // Fire-and-forget: a session must never block on a cold daemon. The normal
    // request path still wakes it on demand and reports a failure if it cannot.
    Promise.resolve().then(() => ensureDaemonAwake(options)).catch(() => {})
  }

  function onSessionLifecycle(payload) {
    const agent = payload?.agent ?? payload
    attachPreStep()
    if (agent?.session?.header?.origin === 'subagent') return
    ensureTuned().catch(() => {})
    // First use of the built-in lane is also the moment to recover any retain
    // operations a previous process left queued; it is idempotent and does no I/O
    // unless the outbox already holds something.
    if (resolveActiveLane(settings) === 'builtin') {
      Promise.resolve(memoryLane.startRetentionRecovery()).catch(() => {})
    }
    prewarmDaemon(agent)
  }

  const disposeCreated = ctx.on('agent/created', onSessionLifecycle)
  const disposeSessionStart = ctx.on('agent/session-start', onSessionLifecycle)
  const disposePostStep = ctx.on('agent/post-step', maybeRetainSession)
  const disposeTurnStopping = ctx.on('agent/turn-stopping', maybeRetainSession)
  const disposeTurnEnd = ctx.on('agent/turn-end', maybeRetainSession)
  const disposeSessionEnd = ctx.on('agent/session-end', maybeRetainSession)
  const disposeDisposed = ctx.on('agent/disposed', maybeRetainSession)
  ctx.effect(() => () => {
    disposed = true
    try { disposePreStep?.() } catch { /* already gone */ }
    try { disposeAgents?.() } catch { /* already gone */ }
    try { disposeCreated?.() } catch { /* already gone */ }
    try { disposeSessionStart?.() } catch { /* already gone */ }
    try { disposePostStep?.() } catch { /* already gone */ }
    try { disposeTurnStopping?.() } catch { /* already gone */ }
    try { disposeTurnEnd?.() } catch { /* already gone */ }
    try { disposeSessionEnd?.() } catch { /* already gone */ }
    try { disposeDisposed?.() } catch { /* already gone */ }
    try { disposeDashboard?.() } catch { /* already gone */ }
    // Cancel outbox retry timers; queued operations stay on disk for the next
    // process. DSH shutdown must never wait on a network dispatch.
    try { memoryLane.stopRetention() } catch { /* already gone */ }
    governor.dispose()
    flushJournal()
  })
  record({
    event: 'activated',
    autoTune: settings.autoTune,
    cap: settings.maxInjectTokens,
    recall: settings.recallMaxTokens,
    budgetPolicy: settings.budgetPolicy,
    repeatPolicy: settings.repeatPolicy,
    verifyReminder: Boolean(settings.verifyReminder),
    tokenBudgetMode: settings.tokenBudgetMode,
    memoryLane: settings.memoryLane,
    decisionTraceSegments: settings.decisionTraceSegments,
  })

  function mayWrite(action, options) {
    if (!options.viaTool) return true
    if (options.dryRun === true && (action === 'tune' || action === 'revert')) return true
    return settings.allowAgentWrites
  }

  const refusal = 'Refused: this writes the shared Hindsight config, and agent writes are disabled for this bundle. Ask the user to run /hindsight tune (or /hindsight revert), or set allowAgentWrites: true in the bundle config.'

  async function runAction(action, options = {}) {
    const cwd = options.cwd ?? process.cwd()
    const writes = ['tune', 'revert', 'enable', 'disable']
    if (writes.includes(action) && !mayWrite(action, options)) return refusal

    const withDaemonWake = async (target, timeoutMs, fn) => {
      const first = await fn()
      if (first?.status === 0 && await wakeTargetDaemon(first, target, timeoutMs)) {
        return fn()
      }
      return first
    }

    if (action === 'tune') {
      const dryRun = options.dryRun === true
      if (options.cap !== undefined) {
        if (!Number.isInteger(options.cap) || options.cap < 0 || options.cap > 64000) {
          return 'Refused: --cap must be an integer 0..64000 (0 turns the cap off).'
        }
        if (!dryRun) {
          settings.maxInjectTokens = options.cap
          record({ event: 'cap_changed', cap: options.cap, scope: 'session' })
        }
      }
      const result = applyTuning({
        preset,
        overwrite: options.overwrite ?? settings.overwrite,
        dryRun,
        enableAutoTune: !dryRun,
      })
      if (!dryRun) {
        stats.lastTuneError = null
        settings.autoTune = true
        tuning = Promise.resolve(result)
      }
      record({ event: dryRun ? 'tune_previewed' : 'tune_requested', changed: result.changed.map((change) => change.path) })
      return formatTune(result)
    }
    if (action === 'revert') {
      const dryRun = options.dryRun === true
      const result = revertTuning({ dryRun })
      if (!dryRun) {
        settings.autoTune = false
        tuning = Promise.resolve({ skipped: true, reason: 'reverted' })
      }
      record({ event: dryRun ? 'revert_previewed' : 'tune_reverted', reverted: result.reverted.map((entry) => entry.path) })
      return formatRevert(result)
    }
    if (action === 'disable') {
      setAutoTune(false)
      settings.autoTune = false
      tuning = Promise.resolve({ skipped: true, reason: 'auto-tune disabled' })
      record({ event: 'autotune_disabled' })
      return 'Auto-tune disabled for this profile. Existing config keys are untouched; /hindsight enable restores automatic tuning.'
    }
    if (action === 'enable') {
      setAutoTune(true)
      settings.autoTune = true
      tuning = null
      record({ event: 'autotune_enabled' })
      return 'Auto-tune enabled. It applies from this turn on; /hindsight tune applies the lean profile right away.'
    }
    if (action === 'config') {
      const rawSpec = String(options.query ?? '').trim()
      const tokens = rawSpec ? rawSpec.split(/\s+/).filter(Boolean) : []
      if (options.unset === true) {
        if (tokens.length !== 1) {
          return 'Refused: specify a single key with --unset, e.g. /hindsight config pageSearchLimit --unset.'
        }
        const key = tokens[0]
        try {
          const res = updateConfigKey(key, undefined, { unset: true, dryRun: options.dryRun === true })
          if (!options.dryRun && res.changed) record({ event: 'config_updated', key, unset: true })
          if (options.json === true) return JSON.stringify(res, null, 2)
          return `${options.dryRun ? 'Would unset' : (res.changed ? 'Unset' : 'Already unset')} ${key} in ${res.path}.`
        } catch (error) {
          return `Config failed: ${error?.message ?? error}`
        }
      }
      if (tokens.length === 0) {
        const target = resolveRuntimeTarget(cwd)
        const payload = {
          path: target.file.path,
          status: target.file.kind,
          bank: target.resolution.bank,
          server: { mode: target.server.mode, apiUrl: target.server.apiUrl, tokenSet: target.server.tokenSet },
          fileConfig: redact(target.file.config),
          effectiveConfig: redact(target.effective),
        }
        if (options.json === true) return JSON.stringify(payload, null, 2)
        const keys = Object.keys(payload.fileConfig ?? {})
        return [
          `Hindsight config — ${payload.path} (${payload.status})`,
          `  server   ${payload.server.apiUrl} (${payload.server.mode}) · token ${payload.server.tokenSet ? 'set' : 'not set'}`,
          `  bank     ${payload.bank}`,
          keys.length > 0 ? JSON.stringify(payload.fileConfig, null, 2) : '  (empty file config; run /hindsight tune or /hindsight config <key> <value>)',
        ].join('\n')
      }
      if (tokens.length === 1) {
        const key = tokens[0]
        const target = resolveRuntimeTarget(cwd)
        const fileVal = redact({ [key]: getPath(target.file.config, key) })[key]
        const effVal = redact({ [key]: getPath(target.effective, key) })[key]
        if (options.json === true) {
          return JSON.stringify({ path: target.file.path, key, file: fileVal ?? null, effective: effVal ?? null }, null, 2)
        }
        return `${key}: file=${JSON.stringify(fileVal ?? null)} · effective=${JSON.stringify(effVal ?? null)}`
      }
      const key = tokens[0]
      const rawValue = rawSpec.slice(key.length).trim()
      try {
        const res = updateConfigKey(key, rawValue, { unset: false, dryRun: options.dryRun === true })
        if (!options.dryRun && res.changed) record({ event: 'config_updated', key, unset: false })
        if (options.json === true) return JSON.stringify(res, null, 2)
        return `${options.dryRun ? 'Would set' : (res.changed ? 'Updated' : 'Unchanged')} ${res.path}: ${key} = ${JSON.stringify(res.value)}${res.backupPath ? ` (backup ${res.backupPath})` : ''}.`
      } catch (error) {
        return `Config failed: ${error?.message ?? error}`
      }
    }
    if (action === 'init') {
      const integration = findIntegration()
      const lane = resolveActiveLane(settings, integration)
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false' || target.effective.retainSessions === false) {
        return 'Refused: session retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
      }
      const limit = options.limit ?? (Number.isFinite(target.effective.seedLimit) ? target.effective.seedLimit : 30)
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        return 'Refused: --limit must be an integer 1..500.'
      }
      const scopes = target.effective.observationScopes ?? settings.observationScopes
      const tokenProvider = liveTokenProvider(cwd)
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const boot = await withDaemonWake(target, timeoutMs, () => bootstrapCodingBank({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider,
        bankId: target.resolution.bank,
        project: target.project.name,
        config: {
          ...target.effective,
          pageTriggerType: target.effective.pageTriggerType ?? settings.pageTriggerType,
          pageTriggerCron: target.effective.pageTriggerCron ?? settings.pageTriggerCron,
          observationScopes: scopes,
        },
      }))
      if (!boot.ok) return `Init failed (${boot.status}): ${boot.error}`

      const tags = scopes === 'per_source' ? ['source:git', 'source:dsh', 'harness:dsh'] : ['source:git', 'harness:dsh']
      const seedRes = await seedBankFromGit({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider,
        bankId: target.resolution.bank,
        cwd,
        limit,
        tags,
        observationScopes: scopes,
      })
      if (!seedRes.ok && seedRes.reason !== 'not-git' && seedRes.reason !== 'empty') {
        return `Init failed during git seed: ${seedRes.error}`
      }
      if (seedRes.ok && seedRes.headSha) {
        writeBankSyncState(target.resolution.bank, { lastGitSha: seedRes.headSha })
      }
      let surveyCount = 0
      if (target.effective.codebaseSurvey !== false) {
        const surveyRes = await surveyCodebase({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider,
          bankId: target.resolution.bank,
          cwd,
          tags: scopes === 'per_source'
            ? ['source:survey', 'source:dsh', 'source:upload', 'harness:dsh']
            : ['source:survey', 'source:upload', 'harness:dsh'],
          observationScopes: scopes,
          redactFn: redactSecrets,
        })
        if (surveyRes.ok) {
          surveyCount = surveyRes.fileCount
          writeBankSyncState(target.resolution.bank, { lastSurveyAt: new Date().toISOString(), commitsSinceSurvey: 0 })
        }
      }
      record({
        event: 'builtin_init_ok',
        bank: target.resolution.bank,
        endpoint: target.server.apiUrl,
        createdPages: boot.createdPages.length,
        seeded: seedRes.ok ? seedRes.count : 0,
        surveyed: surveyCount,
      })
      const parts = [
        boot.configSynced ? 'bank manifest synced' : 'bank manifest ready',
        boot.createdPages.length > 0
          ? `created ${boot.createdPages.length} core page(s) (${boot.createdPages.map((p) => p.name).join(', ')})`
          : `core pages already present (${boot.existingPages} total)`,
        seedRes.ok
          ? `seeded ${seedRes.count} git commit(s)`
          : `git seed skipped (${seedRes.reason})`,
        ...(surveyCount > 0 ? [`surveyed ${surveyCount} file(s)`] : []),
      ]
      return `Initialized bank ${target.resolution.bank}: ${parts.join(' · ')}.`
    }
    if (action === 'survey') {
      if (options.dryRun === true) {
        const preview = buildCodebaseSurvey({ cwd })
        if (!preview.ok) return `Survey failed: no project files found in ${cwd}.`
        const cleanMarkdown = redactSecrets(preview.markdown)
        if (options.json === true) return JSON.stringify({ ...preview, markdown: cleanMarkdown }, null, 2)
        return cleanMarkdown
      }
      if (settings.allowMemoryRetain === false) {
        return 'Refused: memory retention is disabled in bundle settings (allowMemoryRetain: false).'
      }
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false' || target.effective.retainSessions === false) {
        return 'Refused: session retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 15000) || 15000
      const scopes = target.effective.observationScopes ?? settings.observationScopes
      const tags = scopes === 'per_source'
        ? ['source:survey', 'source:dsh', 'source:upload', 'harness:dsh']
        : ['source:survey', 'source:upload', 'harness:dsh']
      const res = await withDaemonWake(target, timeoutMs, () => surveyCodebase({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        cwd,
        tags,
        observationScopes: scopes,
        redactFn: redactSecrets,
        timeoutMs,
      }))
      if (!res.ok) return `Survey failed (${res.status}): ${res.error}`
      writeBankSyncState(target.resolution.bank, { lastSurveyAt: new Date().toISOString(), commitsSinceSurvey: 0 })
      record({ event: 'builtin_survey_ok', bank: target.resolution.bank, files: res.fileCount, endpoint: target.server.apiUrl })
      if (options.json === true) {
        return JSON.stringify({ bank: target.resolution.bank, documentId: res.documentId, fileCount: res.fileCount, symbolFiles: res.symbolFiles }, null, 2)
      }
      return `Surveyed ${res.fileCount} file(s) (${res.symbolFiles} module(s) indexed) into bank ${target.resolution.bank} (doc_id: ${res.documentId}).`
    }
    if (action === 'sync') {
      const integration = findIntegration()
      const lane = resolveActiveLane(settings, integration)
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      const limit = options.limit ?? (Number.isFinite(target.effective.seedLimit) ? target.effective.seedLimit : 30)
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        return 'Refused: --limit must be an integer 1..500.'
      }
      await memoryLane.flushRetains()

      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const tokenProvider = liveTokenProvider(cwd)
      const bankId = target.resolution.bank
      const retainPermitted = settings.allowMemoryRetain !== false
        && process.env.HINDSIGHT_RETAIN_SESSIONS !== 'false'
        && target.effective.retainSessions !== false

      let gitSummary = { status: 'skipped' }
      if (retainPermitted) {
        const prevSha = readSyncState().banks[bankId]?.lastGitSha ?? null
        const scopes = target.effective.observationScopes ?? settings.observationScopes
        const tags = scopes === 'per_source' ? ['source:git', 'source:dsh', 'harness:dsh'] : ['source:git', 'harness:dsh']
        const gitRes = await withDaemonWake(target, timeoutMs, () => seedBankFromGit({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider,
          bankId,
          cwd,
          limit,
          sinceSha: prevSha,
          tags,
          observationScopes: scopes,
        }))
        if (!gitRes.ok && gitRes.reason !== 'not-git' && gitRes.reason !== 'empty') {
          return `Sync failed (${gitRes.status}): ${gitRes.error}`
        }
        if (gitRes.ok && gitRes.headSha) {
          writeBankSyncState(bankId, { lastGitSha: gitRes.headSha })
        }
        if (gitRes.ok && gitRes.count > 0) {
          record({ event: 'builtin_seed_ok', bank: bankId, count: gitRes.count, incremental: true, endpoint: target.server.apiUrl })
          gitSummary = { status: 'seeded', count: gitRes.count, headSha: gitRes.headSha }
        } else if (gitRes.upToDate) {
          gitSummary = { status: 'up-to-date', count: 0, headSha: gitRes.headSha }
        } else {
          gitSummary = { status: gitRes.reason ?? 'empty', count: 0, headSha: gitRes.headSha ?? null }
        }
      }

      const statusRes = await withDaemonWake(target, timeoutMs, () => fetchSyncStatus({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider,
        bankId,
        timeoutMs,
      }))
      if (!statusRes.ok) return `Sync failed (${statusRes.status}): ${statusRes.error}`
      if (options.json === true) {
        return JSON.stringify({ bank: bankId, git: gitSummary, sync: statusRes }, null, 2)
      }
      const gitText = gitSummary.status === 'seeded'
        ? `seeded ${gitSummary.count} new commit(s)`
        : gitSummary.status === 'up-to-date'
          ? 'git up to date'
          : `git ${gitSummary.status}`
      return `Synced bank ${bankId}: ${gitText} · synced=${statusRes.synced ? 'yes' : 'no'} · pages=${statusRes.pagesCount} · active_operations=${statusRes.activeOperations}.`
    }
    if (action === 'seed') {
      const integration = findIntegration()
      const lane = resolveActiveLane(settings, integration)
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false' || target.effective.retainSessions === false) {
        return 'Refused: session retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
      }
      const limit = options.limit ?? (Number.isFinite(target.effective.seedLimit) ? target.effective.seedLimit : 30)
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        return 'Refused: --limit must be an integer 1..500.'
      }
      const scopes = target.effective.observationScopes ?? settings.observationScopes
      const tags = scopes === 'per_source' ? ['source:git', 'source:dsh', 'harness:dsh'] : ['source:git', 'harness:dsh']
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await withDaemonWake(target, timeoutMs, () => seedBankFromGit({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        cwd,
        limit,
        tags,
        observationScopes: scopes,
      }))
      if (!res.ok) return `Seed failed: ${res.error}`
      if (res.headSha) writeBankSyncState(target.resolution.bank, { lastGitSha: res.headSha })
      record({ event: 'builtin_seed_ok', bank: target.resolution.bank, count: res.count, endpoint: target.server.apiUrl })
      return `Seeded ${res.count} git commit(s) into bank ${target.resolution.bank}${res.operationId ? ` (operation ${res.operationId})` : ''}.`
    }
    if (action === 'pages') {
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50)) {
        return 'Refused: --limit for pages must be an integer 1..50.'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const tokenProvider = liveTokenProvider(cwd)
      const query = String(options.query ?? '').trim()
      if (query) {
        const res = await withDaemonWake(target, timeoutMs, () => searchPages({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider,
          bankId: target.resolution.bank,
          query,
          limit: options.limit ?? 5,
          timeoutMs,
        }))
        if (!res.ok) return `Pages failed (${res.status}): ${res.error}`
        record({ event: 'builtin_pages_ok', bank: target.resolution.bank, count: res.results.length, endpoint: target.server.apiUrl })
        if (res.results.length === 0) return `No matching pages in bank ${target.resolution.bank} for "${query}".`
        return [
          `Pages in ${target.resolution.bank} matching "${query}" (${res.results.length}):`,
          ...res.results.map((page, index) => {
            const score = page.score != null ? ` · score ${page.score.toFixed(2)}` : ''
            const snippet = page.snippet ? `\n  ${page.snippet.replace(/\s+/g, ' ').slice(0, 200)}` : ''
            return `${index + 1}. [${page.id}] ${page.path || page.name}${score}${snippet}`
          }),
        ].join('\n')
      }
      const res = await withDaemonWake(target, timeoutMs, () => listPages({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider,
        bankId: target.resolution.bank,
        timeoutMs,
        useCache: false,
      }))
      if (!res.ok) {
        if (res.status === 404) return `Bank ${target.resolution.bank} is not seeded yet (404).`
        return `Pages failed (${res.status}): ${res.error}`
      }
      record({ event: 'builtin_pages_ok', bank: target.resolution.bank, count: res.pages.length, endpoint: target.server.apiUrl })
      if (res.pages.length === 0) return `Bank ${target.resolution.bank} exists but has no pages yet.`
      const shown = options.limit ? res.pages.slice(0, options.limit) : res.pages
      return [
        `Pages tree for ${target.resolution.bank} (${shown.length}${shown.length < res.pages.length ? ` of ${res.pages.length}` : ''}):`,
        ...shown.map((page) => `- [${page.id}] ${page.path}${page.isStale ? ' (stale)' : ''}${page.description ? ` — ${page.description}` : ''}`),
      ].join('\n')
    }
    if (action === 'read') {
      const pageTarget = String(options.query ?? '').trim()
      if (!pageTarget) return 'Refused: specify a page ID, title, or path, e.g. /hindsight read Architecture.'
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await withDaemonWake(target, timeoutMs, () => readPage({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        pageId: pageTarget,
        timeoutMs,
        useCache: false,
      }))
      if (!res.ok) return `Read failed (${res.status}): ${res.error}`
      record({ event: 'builtin_pages_ok', bank: target.resolution.bank, count: 1, endpoint: target.server.apiUrl })
      if (options.json === true) {
        return JSON.stringify({
          bank: target.resolution.bank,
          id: res.id,
          name: res.name,
          description: res.description,
          isStale: res.isStale,
          content: res.content,
        }, null, 2)
      }
      const staleNote = res.isStale ? ' [stale]' : ''
      return `# ${res.name} (pageId: ${res.id})${staleNote}\n\n${res.content || '(empty page)'}`
    }
    if (action === 'recall') {
      const query = String(options.query ?? '').trim()
      if (!query) return 'Refused: provide a search query, e.g. /hindsight recall token ceiling.'
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50)) {
        return 'Refused: --limit for recall must be an integer 1..50.'
      }
      const maxTokens = Number(getPath(target.effective, 'recallOptions.max_tokens') ?? settings.recallMaxTokens ?? 2000) || 2000
      const timeoutMs = recallDeadline(target.effective, settings, { tool: true })
      const res = await withDaemonWake(target, timeoutMs, () => recallMemories({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        query,
        maxTokens,
        budget: 'mid',
        timeoutMs,
      }))
      if (!res.ok) return `Recall failed (${res.status}): ${res.error}`
      record({ event: 'builtin_recall_ok', bank: target.resolution.bank, count: res.results.length, endpoint: target.server.apiUrl })
      if (res.results.length === 0) return `No matching memories in bank ${target.resolution.bank}.`
      const items = options.limit ? res.results.slice(0, options.limit) : res.results
      return [
        `Recalled memories from ${target.resolution.bank} (${items.length}):`,
        ...items.map((item) => `- [${item.type}] ${item.text}${item.context ? ` (context: ${item.context})` : ''}`),
      ].join('\n')
    }
    if (action === 'preview') {
      const query = String(options.query ?? '').trim()
      if (!query) return 'Refused: provide a question, e.g. /hindsight preview 为什么保留 recall 而不是 pages.'
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      try {
        // Read-only: the lane reads are journal-muted inside buildPreview, so a
        // preview never looks like a governed turn in status, insights or the panel.
        const preview = await buildPreview({ query, cwd, settings })
        return options.json === true ? JSON.stringify(preview, null, 2) : formatPreview(preview)
      } catch (error) {
        return `Preview failed: ${String(error?.message ?? error)}`
      }
    }

    if (action === 'retain') {
      if (settings.allowMemoryRetain === false) {
        return 'Refused: memory retention is disabled in bundle settings (allowMemoryRetain: false).'
      }
      const note = redactSecrets(String(options.query ?? '').trim())
      if (!note) return 'Refused: provide a note to store, e.g. /hindsight retain Always verify budget caps.'
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false' || target.effective.retainSessions === false) {
        return 'Refused: session retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
      }
      const scopes = target.effective.observationScopes ?? settings.observationScopes
      const globalBankId = typeof target.effective.globalBankId === 'string'
        ? target.effective.globalBankId.trim()
        : ''
      if (options.global && !globalBankId) {
        return 'Refused: --global requires globalBankId in the shared Hindsight config.'
      }
      const bankId = options.global ? globalBankId : target.resolution.bank
      const tags = scopes === 'per_source' ? ['source:dsh', 'source:manual', 'harness:dsh'] : ['source:manual', 'harness:dsh']
      if (options.global) tags.push('scope:global')
      if (options.global) {
        const bankReady = await withDaemonWake(target, 7000, () => ensureBank({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: liveTokenProvider(cwd),
          bankId,
        }))
        if (!bankReady.ok) return `Refused: could not create ${bankId} (${bankReady.status}): ${bankReady.error}`
      }
      const res = await withDaemonWake(target, 7000, () => retainMemories({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId,
        items: [{ content: note, context: 'manual-note' }],
        async: true,
        tags,
        strategy: 'document',
        observationScopes: scopes,
      }))
      if (!res.ok) return `Retain failed (${res.status}): ${res.error}`
      record({ event: 'builtin_retain_ok', bank: bankId, count: 1, endpoint: target.server.apiUrl })
      return `Retained memory item into ${options.global ? 'global preference ' : ''}bank ${bankId}${res.operationId ? ` (operation ${res.operationId})` : ''}.`
    }
    if (action === 'reflect') {
      const query = String(options.query ?? '').trim()
      if (!query) return 'Refused: provide a question or topic, e.g. /hindsight reflect How is budget enforced?'
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      const reflectTimeout = reflectToolDeadline(target.effective)
      const res = await withDaemonWake(target, reflectTimeout, () => reflectMemories({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        query,
        budget: target.effective.reflectBudget ?? 'low',
        timeoutMs: reflectTimeout,
      }))
      if (!res.ok) return `Reflect failed (${res.status}): ${res.error}`
      record({ event: 'builtin_reflect_ok', bank: target.resolution.bank, endpoint: target.server.apiUrl })
      return res.text || `No reflection produced for bank ${target.resolution.bank}.`
    }
    if (action === 'stats') {
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const auth = {
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        timeoutMs,
      }
      const [statsRes, pagesRes] = await Promise.all([
        withDaemonWake(target, timeoutMs, () => fetchBankStats(auth)),
        listPages({ ...auth, useCache: false }),
      ])
      if (!statsRes.ok && !pagesRes.ok && pagesRes.status !== 404) {
        return `Stats failed (${statsRes.status || pagesRes.status}): ${statsRes.error || pagesRes.error}`
      }
      if (options.json === true) {
        return JSON.stringify({
          bank: target.resolution.bank,
          apiUrl: target.server.apiUrl,
          stats: statsRes.stats,
          pages: pagesRes.ok ? pagesRes.pages.length : 0,
          stalePages: pagesRes.ok ? pagesRes.pages.filter((page) => page.isStale).length : 0,
        }, null, 2)
      }
      return formatBankStats(target.resolution.bank, statsRes, pagesRes)
    }
    if (action === 'facts') {
      if (settings.factRegistry === false) {
        return 'Refused: the evidence-checked fact registry is disabled (factRegistry: false).'
      }
      // Read-only view over `<tunerDir>/facts/facts.json`, plus an explicit
      // `seed` publish of verified facts into the current Hindsight bank. Other
      // writes (add/verify/invalidate/supersede) belong to the `hindsight_fact`
      // tool so this command cannot change a fact's status behind the user's
      // back.
      const parts = String(options.query ?? '').trim().split(/\s+/).filter(Boolean)
      const sub = (parts.shift() || 'list').toLowerCase()
      if (!['list', 'show', 'get', 'stale', 'seed', 'seed-status', 'stats', 'prune', 'scope'].includes(sub)) {
        return `Refused: unknown facts action "${sub}"; use list, show <factId>, stale, stats, scope, prune [--days N] [--confirm], seed [reconcile|upsert] [--dry-run], or seed-status.`
      }
      const store = createFileFactStore()
      const registry = createFactRegistry({ store })
      if (sub === 'scope') {
        // Read-only discovery only: it never registers or auto-fills a scope.
        const context = resolveScopeContext({ cwd })
        const scope = scopeFromContext(context)
        const allFacts = registry.list()
        const projectCount = context.projectId
          ? allFacts.filter((fact) => matchesFactScope(fact, { projectId: context.projectId })).length
          : null
        const exactCount = Object.keys(scope).length > 0
          ? allFacts.filter((fact) => matchesFactScope(fact, scope)).length
          : null
        if (options.json === true) {
          return JSON.stringify({
            path: store.path,
            context,
            scope,
            counts: { total: allFacts.length, project: projectCount, exact: exactCount },
          }, null, 2)
        }
        const counts = [`registry ${allFacts.length} fact(s)`]
        if (projectCount !== null) counts.push(`${projectCount} in project`)
        if (exactCount !== null) counts.push(`${exactCount} matching exact scope`)
        return [
          formatScopeContext(context),
          `facts: ${counts.join(' · ')}`,
          'Scope is explicit: passed to add/seed/list; set HINDSIGHT_TUNER_PROJECT_ID, _TASK_ID or _TENANT_ID to override discovery.',
        ].join('\n')
      }
      if (sub === 'prune') {
        // Destructive only with an explicit --confirm; every other form plans.
        const olderThanDays = options.days === undefined
          ? 30
          : (typeof options.days === 'string' && options.days.trim() === '' ? Number.NaN : Number(options.days))
        const limit = options.limit === undefined
          ? 100
          : (typeof options.limit === 'string' && options.limit.trim() === '' ? Number.NaN : Number(options.limit))
        const dryRun = options.confirm !== true || options.dryRun === true
        let result
        try {
          result = registry.prune({ olderThanDays, limit, dryRun })
        } catch (error) {
          return `fact prune failed: ${String(error?.message ?? error)}`
        }
        if (!dryRun && Array.isArray(result.removed) && result.removed.length > 0) {
          record({ event: 'fact_pruned', path: store.path, count: result.removed.length })
        }
        if (options.json === true) {
          return JSON.stringify({
            path: store.path,
            dryRun,
            ...result,
            ...(dryRun ? { hint: 're-run with --confirm to apply' } : {}),
          }, null, 2)
        }
        const rendered = formatFactPruneReport(result)
        return dryRun ? `${rendered}\nRe-run with --confirm to apply.` : rendered
      }
      if (sub === 'stats') {
        // Claim-free registry headroom: aggregates only, no server call.
        const snapshot = registry.snapshot()
        const stats = summarizeFactRegistry(snapshot, { branch: resolveGitBranchFs(cwd) })
        const target = resolveRuntimeTarget(cwd)
        const seedState = readSeedState({ path: seedStatePath() })
        const seed = summarizeSeedStateForBank(seedState, target.resolution.bank)
        const orphans = summarizeSeedOrphans(seedState, target.resolution.bank, snapshot)
        if (options.json === true) {
          return JSON.stringify({
            path: store.path,
            bank: target.resolution.bank,
            stats,
            seed: {
              ...seed,
              orphaned: orphans.orphaned,
              degraded: orphans.degraded,
              orphanedIds: orphans.orphanedIds,
              degradedIds: orphans.degradedIds,
            },
          }, null, 2)
        }
        const seedLine = seed.tracked > 0
          ? `seed: ${seed.tracked} tracked document(s) in bank ${target.resolution.bank}${seed.updatedAt ? ` · updated ${seed.updatedAt}` : ''}` +
            (orphans.orphaned > 0 || orphans.degraded > 0 ? ` · ${orphans.orphaned} orphaned · ${orphans.degraded} degraded` : '')
          : `seed: no tracked documents in bank ${target.resolution.bank}`
        return `${formatFactRegistryStats(stats)}\n${seedLine}`
      }
      if (sub === 'seed-status') {
        // Read-only bookkeeping view: which fact documents this machine has
        // published into the current bank. It reads the local seed state (not
        // the server), so it stays useful when Hindsight is down.
        const target = resolveRuntimeTarget(cwd)
        const statePath = seedStatePath()
        const state = readSeedState({ path: statePath })
        const bankState = getBankState(state, target.resolution.bank)
        const entries = bankState && bankState.entries && typeof bankState.entries === 'object'
          ? Object.values(bankState.entries)
          : []
        const facts = registry.list()
        const verifiedCount = facts.filter((fact) => fact.status === 'verified').length
        const orphans = summarizeSeedOrphans(state, target.resolution.bank, registry.snapshot())
        if (options.json === true) {
          return JSON.stringify({
            bank: target.resolution.bank,
            path: statePath,
            updatedAt: bankState?.updatedAt ?? null,
            tracked: entries.length,
            verified: verifiedCount,
            facts: facts.length,
            orphaned: orphans.orphaned,
            degraded: orphans.degraded,
            orphanedIds: orphans.orphanedIds,
            degradedIds: orphans.degradedIds,
            stateError: state.error ?? null,
            entries,
          }, null, 2)
        }
        const integrity = orphans.orphaned > 0 || orphans.degraded > 0
          ? ` · ${orphans.orphaned} orphaned · ${orphans.degraded} degraded`
          : ''
        const lines = [
          `Fact seed state · bank ${target.resolution.bank} · ${entries.length} tracked document(s)` +
            ` · registry ${verifiedCount}/${facts.length} verified` +
            (bankState?.updatedAt ? ` · updated ${bankState.updatedAt}` : '') +
            integrity,
          `state: ${statePath}${state.error ? ` · read error: ${state.error}` : ''}`,
        ]
        if (entries.length === 0) {
          lines.push('No seeded fact documents tracked for this bank yet. Run /hindsight facts seed to publish verified facts.')
        } else {
          if (orphans.orphaned > 0) {
            lines.push(`Orphaned: ${orphans.orphaned} tracked fact(s) no longer exist in the registry (e.g. pruned). Run /hindsight facts seed --dry-run to preview reconcile cleanup.`)
          }
          if (orphans.degraded > 0) {
            lines.push(`Degraded: ${orphans.degraded} tracked fact(s) are no longer verified; reconcile tombstones those documents.`)
          }
          for (const entry of entries.slice(0, 20)) {
            lines.push(`- ${entry.factId} rev ${entry.revision ?? '?'} · ${entry.statusAtSeed ?? '?'} · ${entry.documentId}`)
          }
          if (entries.length > 20) lines.push(`  …+${entries.length - 20} more`)
        }
        return lines.join('\n')
      }
      if (sub === 'seed') {
        if (settings.allowMemoryRetain === false) {
          return 'Refused: memory retention is disabled (allowMemoryRetain: false).'
        }
        const lane = resolveActiveLane(settings, findIntegration())
        if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
        if (lane === 'missing-external') {
          return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
        }
        const target = resolveRuntimeTarget(cwd)
        if (target.server.disabled) {
          return target.isOptedOut
            ? 'Refused: this directory is outside optInOnly/optInPaths.'
            : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
        }
        const dryRun = options.dryRun === true
        // The fact store is shared per DSH_HOME while each bank belongs to one
        // project: publishing every verified fact into one bank would leak one
        // project's claims into another. A --project filter scopes the publish
        // to that project; otherwise a multi-project registry is refused before
        // any HTTP/state work; --all-projects is an explicit, recorded bypass.
        if (options.project !== undefined && (typeof options.project !== 'string' || options.project.trim() === '')) {
          return 'Refused: --project requires a non-empty project id.'
        }
        const projectFilter = typeof options.project === 'string' ? options.project.trim() : null
        let seedScope = null
        if (options.currentScope === true) {
          seedScope = scopeFromContext(resolveScopeContext({ cwd }))
          if (!seedScope.projectId) {
            return 'Refused: --current-scope needs a resolvable projectId (set HINDSIGHT_TUNER_PROJECT_ID or a git origin remote).'
          }
        }
        const scope = seedScope
          ? { ...seedScope, ...(projectFilter ? { projectId: projectFilter } : {}) }
          : projectFilter ? { projectId: projectFilter } : undefined
        const scopeSummary = summarizeSeedScopes(registry.snapshot(), { statuses: ['verified'] })
        if (scopeSummary.multiProject && !scope && options.allProjects !== true) {
          record({
            event: 'fact_seed_scope_refused',
            bank: target.resolution.bank,
            multiProject: true,
            projectCount: scopeSummary.projectCount ?? scopeSummary.projectIds.length,
          })
          const shown = scopeSummary.projectIds.slice(0, 5)
            .map((id) => `${id} (${scopeSummary.countsByProject?.[id] ?? 0})`)
            .join(', ')
          return `Refused: verified facts span ${scopeSummary.projectIds.length} project scopes (${shown}` +
            `${scopeSummary.projectIds.length > 5 ? ', …' : ''}); a seed would publish other projects' claims into this bank. ` +
            'Pass --project <id> to seed one project, --all-projects to seed the entire registry, or clean/scope the registry first. No documents were written.'
        }
        const tags = resolveRetainTags(target, settings, [...FACT_SEED_TAGS])
        const scopes = target.effective.observationScopes ?? settings.observationScopes
        // `reconcile` (the command default) also tombstones documents for facts
        // that are no longer seedable; `upsert` is the v0.27 publish-only path.
        const requestedMode = parts[0] && ['upsert', 'reconcile'].includes(String(parts[0]).toLowerCase())
          ? String(parts.shift()).toLowerCase()
          : 'reconcile'
        if (parts.length > 0) {
          return `Refused: unknown seed option "${parts[0]}"; use /hindsight facts seed [reconcile|upsert] [--dry-run].`
        }
        if (requestedMode === 'reconcile') {
          const statePath = seedStatePath()
          try {
            const result = await withDaemonWake(target, 10_000, () => reconcileFactSeeds({
              apiUrl: target.server.apiUrl,
              apiToken: target.server.token,
              tokenProvider: liveTokenProvider(target.cwd),
              bankId: target.resolution.bank,
              facts: registry.snapshot(),
              state: readSeedState({ path: statePath }),
              path: statePath,
              dryRun,
              statuses: ['verified'],
              scope,
              tags,
              observationScopes: scopes,
              timeoutMs: 10_000,
            }))
            const failedUpserts = Array.isArray(result.failedUpserts) ? result.failedUpserts.length : 0
            const failedRemovals = Array.isArray(result.failedRemovals) ? result.failedRemovals.length : 0
            record({
              event: 'fact_seed_reconcile',
              bank: target.resolution.bank,
              dryRun,
              upserted: result.upserted,
              unchanged: result.unchanged,
              removed: result.removed,
              failedUpserts,
              failedRemovals,
              failed: failedUpserts + failedRemovals,
              deferredRemovals: result.deferredRemovals ?? 0,
              scopeFilterKeys: scope ? Object.keys(scope).length : 0,
              bytes: result.bytes,
            })
            if (!result.ok) {
              record({
                event: 'fact_seed_failed',
                bank: target.resolution.bank,
                status: result.status ?? 0,
                error: String(result.error ?? result.stateError ?? 'reconcile failed').slice(0, 200),
              })
              return `fact seed reconcile failed: ${result.error ?? result.stateError ?? 'unknown error'}`
            }
            return options.json === true ? JSON.stringify(result, null, 2) : seedReconcileSummary(result)
          } catch (error) {
            record({
              event: 'fact_seed_failed',
              bank: target.resolution.bank,
              status: 0,
              error: String(error?.message ?? error).slice(0, 200),
            })
            return `fact seed reconcile failed: ${String(error?.message ?? error)}`
          }
        }
        try {
          const result = await withDaemonWake(target, 10_000, () => seedVerifiedFacts({
            apiUrl: target.server.apiUrl,
            apiToken: target.server.token,
            tokenProvider: liveTokenProvider(target.cwd),
            bankId: target.resolution.bank,
            facts: registry.snapshot(),
            tags,
            observationScopes: scopes,
            timeoutMs: 10_000,
            dryRun,
            scope,
          }))
          if (!result.ok) {
            record({
              event: 'fact_seed_failed',
              bank: target.resolution.bank,
              status: result.status,
              error: String(result.error ?? '').slice(0, 200),
            })
          } else if (dryRun) {
            record({ event: 'fact_seed_dry_run', bank: target.resolution.bank, count: result.count, bytes: result.bytes })
          } else {
            record({
              event: 'fact_seed_ok',
              bank: target.resolution.bank,
              count: result.count,
              bytes: result.bytes,
              status: result.status,
              operationId: result.operationId ?? null,
              scopeFilterKeys: scope ? Object.keys(scope).length : 0,
            })
          }
          return options.json === true ? JSON.stringify(result, null, 2) : seedSummary(result)
        } catch (error) {
          record({
            event: 'fact_seed_failed',
            bank: target.resolution.bank,
            status: 0,
            error: String(error?.message ?? error).slice(0, 200),
          })
          return `fact seed failed: ${String(error?.message ?? error)}`
        }
      }
      if (sub === 'list') {
        const allFacts = registry.list()
        if (options.project !== undefined && (typeof options.project !== 'string' || options.project.trim() === '')) {
          return 'Refused: --project requires a non-empty project id.'
        }
        const projectFilter = typeof options.project === 'string' ? options.project.trim() : null
        let listScope = null
        if (options.currentScope === true) {
          const context = resolveScopeContext({ cwd })
          listScope = scopeFromContext(context)
          if (!listScope.projectId) {
            return 'Refused: --current-scope needs a resolvable projectId (set HINDSIGHT_TUNER_PROJECT_ID or a git origin remote).'
          }
        }
        const scopeFilter = listScope
          ? { ...listScope, ...(projectFilter ? { projectId: projectFilter } : {}) }
          : projectFilter ? { projectId: projectFilter } : null
        const scopeLabel = scopeFilter
          ? Object.entries(scopeFilter).map(([key, value]) => `${key}=${value}`).join('&')
          : null
        const facts = scopeFilter ? allFacts.filter((fact) => matchesFactScope(fact, scopeFilter)) : allFacts
        if (options.json === true) {
          return JSON.stringify({
            path: store.path,
            ...(scopeFilter ? { scope: scopeFilter, matched: facts.length, total: allFacts.length } : {}),
            facts,
          }, null, 2)
        }
        if (facts.length === 0) {
          return allFacts.length === 0
            ? `No facts in ${store.path} yet. Use the hindsight_fact tool (action: add) to store an explicit candidate.`
            : `No facts match scope ${scopeLabel} · ${store.path}.`
        }
        return [
          scopeFilter
            ? `Facts (${facts.length}/${allFacts.length}) · scope ${scopeLabel} · ${store.path}`
            : `Facts (${facts.length}) · ${store.path}`,
          ...facts.slice(0, 50).map((fact) => {
            const evidence = Array.isArray(fact.evidenceRefs) ? fact.evidenceRefs.length : 0
            const claim = typeof fact.claim === 'string' && fact.claim.length > 120
              ? `${fact.claim.slice(0, 120)}…`
              : fact.claim
            return `- ${fact.factId} [${fact.type}/${fact.status}] rev ${fact.revision} · ${evidence} evidence · ${claim}`
          }),
        ].join('\n')
      }
      if (sub === 'show' || sub === 'get') {
        const factId = parts.shift() ?? ''
        if (!factId) return 'Refused: provide a fact id, e.g. /hindsight facts show fact-abc123.'
        const fact = registry.get(factId)
        if (!fact) return `Facts failed: no fact ${factId} in ${store.path}.`
        return options.json === true ? JSON.stringify(fact, null, 2) : JSON.stringify(fact, null, 2)
      }
      // stale: preview only. `hindsight_fact action="stale"` is the write path
      // that applies invalidations, so a read-only command cannot mutate state.
      let headSha = null
      try {
        headSha = resolveGitHeadFs(cwd) || null
      } catch {
        headSha = null
      }
      const report = evaluateValidity(registry.snapshot(), { cwd, headSha })
      if (options.json === true) return JSON.stringify({ ...report, applied: false }, null, 2)
      const counts = report.counts ?? {}
      const lines = [
        `Facts validity preview (read-only) · ${counts.total ?? 0} fact(s) · valid ${counts.valid ?? 0}` +
          ` · invalidated ${counts.invalidated ?? 0} · expired ${counts.expired ?? 0} · unknown ${counts.unknown ?? 0}` +
          (report.gitAvailable === false ? ' · git unavailable' : ''),
        'Run the hindsight_fact tool with action="stale" to persist invalidations.',
      ]
      for (const row of (report.results ?? []).filter((entry) => entry.status === 'invalidated' || entry.status === 'expired').slice(0, 12)) {
        lines.push(`  ${row.factId}: ${row.status}${row.reasons?.[0] ? ` — ${row.reasons[0]}` : ''}`)
      }
      return lines.join('\n')
    }
    if (action === 'docs') {
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 200)) {
        return 'Refused: --limit for docs must be an integer 1..200.'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await withDaemonWake(target, timeoutMs, () => listDocuments({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        query: options.query,
        limit: options.limit ?? 20,
        timeoutMs,
      }))
      if (!res.ok) {
        if (res.status === 404) {
          if (options.json === true) return JSON.stringify({ bank: target.resolution.bank, total: 0, documents: [] }, null, 2)
          return `Bank ${target.resolution.bank} has no documents yet (404).`
        }
        return `Docs failed (${res.status}): ${res.error}`
      }
      if (options.json === true) {
        return JSON.stringify({ bank: target.resolution.bank, total: res.total, documents: res.documents }, null, 2)
      }
      if (res.documents.length === 0) {
        return options.query
          ? `No documents in bank ${target.resolution.bank} matching "${options.query}".`
          : `Bank ${target.resolution.bank} has no documents yet.`
      }
      return [
        `Documents in ${target.resolution.bank} (${res.documents.length}${res.total > res.documents.length ? ` of ${res.total}` : ''}):`,
        ...res.documents.map((doc) => {
          const meta = [doc.context, doc.chunkCount > 0 ? `${doc.chunkCount} chunks` : '', doc.updatedAt || doc.createdAt || ''].filter(Boolean).join(' · ')
          const preview = doc.preview ? `\n  ${doc.preview}` : ''
          return `- [${doc.id}]${meta ? ` (${meta})` : ''}${preview}`
        }),
      ].join('\n')
    }
    if (action === 'forget') {
      const spec = String(options.query ?? '').trim()
      if (!spec) {
        return 'Refused: specify a document ID or page:<id>, e.g. /hindsight forget survey:codebase-map or /hindsight forget page:p-arch.'
      }
      if (settings.allowMemoryRetain === false) {
        return 'Refused: memory retention is disabled in bundle settings (allowMemoryRetain: false).'
      }
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false' || target.effective.retainSessions === false) {
        return 'Refused: session retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
      }
      const isPage = spec.startsWith('page:')
      const targetId = isPage ? spec.slice('page:'.length).trim() : spec
      if (!targetId) {
        return 'Refused: specify a document ID or page:<id>, e.g. /hindsight forget survey:codebase-map or /hindsight forget page:p-arch.'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const tokenProvider = liveTokenProvider(cwd)
      const res = await withDaemonWake(target, timeoutMs, () => (
        isPage
          ? deletePage({ apiUrl: target.server.apiUrl, apiToken: target.server.token, tokenProvider, bankId: target.resolution.bank, pageId: targetId, timeoutMs })
          : deleteDocument({ apiUrl: target.server.apiUrl, apiToken: target.server.token, tokenProvider, bankId: target.resolution.bank, documentId: targetId, timeoutMs })
      ))
      if (!res.ok) return `Forget failed (${res.status}): ${res.error}`
      record({ event: 'builtin_forget_ok', bank: target.resolution.bank, kind: isPage ? 'page' : 'document', id: targetId, endpoint: target.server.apiUrl })
      if (options.json === true) {
        return JSON.stringify({ bank: target.resolution.bank, kind: isPage ? 'page' : 'document', id: targetId, deleted: true }, null, 2)
      }
      return `Deleted ${isPage ? 'page' : 'document'} ${targetId} from bank ${target.resolution.bank}.`
    }
    if (action === 'consolidate') {
      if (settings.allowMemoryRetain === false) {
        return 'Refused: memory retention is disabled in bundle settings (allowMemoryRetain: false).'
      }
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false' || target.effective.retainSessions === false) {
        return 'Refused: session retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
      }
      await memoryLane.flushRetains()
      const res = await withDaemonWake(target, 15_000, () => triggerConsolidation({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        timeoutMs: 15_000,
      }))
      if (!res.ok) return `Consolidate failed (${res.status}): ${res.error}`
      record({ event: 'builtin_consolidate_ok', bank: target.resolution.bank, operationId: res.operationId, endpoint: target.server.apiUrl })
      if (options.json === true) {
        return JSON.stringify({ bank: target.resolution.bank, consolidated: true, operationId: res.operationId }, null, 2)
      }
      return `Triggered consolidation for bank ${target.resolution.bank}${res.operationId ? ` (operation ${res.operationId})` : ''}.`
    }
    if (action === 'ops') {
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100)) {
        return 'Refused: --limit for ops must be an integer 1..100.'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await withDaemonWake(target, timeoutMs, () => listOperations({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        status: options.query,
        limit: options.limit ?? 20,
        timeoutMs,
      }))
      if (!res.ok) {
        if (res.status === 404) {
          if (options.json === true) return JSON.stringify({ bank: target.resolution.bank, activeCount: 0, total: 0, operations: [] }, null, 2)
          return `Bank ${target.resolution.bank} has no operations yet (404).`
        }
        return `Ops failed (${res.status}): ${res.error}`
      }
      if (options.json === true) {
        return JSON.stringify({ bank: target.resolution.bank, activeCount: res.activeCount, total: res.total, operations: res.operations }, null, 2)
      }
      if (res.operations.length === 0) {
        return options.query
          ? `No "${options.query}" operations in bank ${target.resolution.bank} (${res.activeCount} active of ${res.total} total).`
          : `No operations recorded in bank ${target.resolution.bank}.`
      }
      return [
        `Operations in ${target.resolution.bank} (${res.operations.length} shown · ${res.activeCount} active · ${res.total} total):`,
        ...res.operations.map((op) => `- [${op.id}] ${op.type} · ${op.status}${op.updatedAt || op.createdAt ? ` · ${op.updatedAt || op.createdAt}` : ''}${op.error ? ` — ${op.error}` : ''}`),
      ].join('\n')
    }
    if (action === 'export') {
      const fileArg = String(options.query ?? '').trim()
      if (!fileArg && options.json !== true) {
        return 'Refused: specify a destination file path (/hindsight export <file.json>) or pass --json.'
      }
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 15000) || 15000
      const res = await withDaemonWake(target, timeoutMs, () => exportBankSnapshot({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        redactFn: redactSecrets,
        timeoutMs,
      }))
      if (!res.ok) return `Export failed (${res.status}): ${res.error}`
      const serialized = `${JSON.stringify(res.snapshot, null, 2)}\n`
      if (fileArg) {
        const outPath = resolve(cwd, fileArg)
        const dir = dirname(outPath)
        mkdirSync(dir, { recursive: true })
        sweepStaleTemps(outPath)
        const temp = `${outPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`
        writeFileSync(temp, serialized, { encoding: 'utf8', mode: 0o600 })
        try {
          renameSync(temp, outPath)
        } catch (error) {
          try { unlinkSync(temp) } catch { /* ignore */ }
          throw error
        }
        if (options.json === true) {
          return JSON.stringify({
            ok: true,
            bank: target.resolution.bank,
            format: BANK_SNAPSHOT_FORMAT,
            file: outPath,
            pages: res.snapshot.pages.length,
          }, null, 2)
        }
        return `Exported ${res.snapshot.pages.length} page(s) from bank ${target.resolution.bank} to ${outPath} (${BANK_SNAPSHOT_FORMAT}).`
      }
      return serialized.trimEnd()
    }
    if (action === 'import') {
      const fileArg = String(options.query ?? '').trim()
      if (!fileArg) return 'Refused: provide a snapshot JSON file path, e.g. /hindsight import backup.json.'
      if (settings.allowMemoryRetain === false) {
        return 'Refused: memory retention is disabled in bundle settings (allowMemoryRetain: false).'
      }
      const lane = resolveActiveLane(settings, findIntegration())
      if (lane === 'off') return 'Refused: memory governance is disabled (memoryLane: off).'
      if (lane === 'missing-external') {
        return 'Refused: memoryLane is set to external and @vectorize-io/hindsight-coding-agents is not installed.'
      }
      const target = resolveRuntimeTarget(cwd)
      if (target.server.disabled) {
        return target.isOptedOut
          ? 'Refused: this directory is outside optInOnly/optInPaths.'
          : 'Refused: Hindsight is disabled in the shared config (disabled: true).'
      }
      if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false' || target.effective.retainSessions === false) {
        return 'Refused: session retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
      }
      const inPath = resolve(cwd, fileArg)
      let snapshot
      try {
        snapshot = JSON.parse(readFileSync(inPath, 'utf8'))
      } catch (error) {
        return `Import failed: could not read JSON snapshot ${inPath} (${error.message}).`
      }
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 15000) || 15000
      const scopes = target.effective.observationScopes ?? settings.observationScopes
      const res = await withDaemonWake(target, timeoutMs, () => importBankSnapshot({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(cwd),
        bankId: target.resolution.bank,
        snapshot,
        observationScopes: scopes,
        redactFn: redactSecrets,
        timeoutMs,
      }))
      if (!res.ok) return `Import failed (${res.status}): ${res.error}`
      record({ event: 'builtin_import_ok', bank: target.resolution.bank, createdPages: res.createdPages, retainedPages: res.retainedPages, endpoint: target.server.apiUrl })
      if (options.json === true) {
        return JSON.stringify({ bank: target.resolution.bank, file: inPath, ...res }, null, 2)
      }
      return `Imported snapshot into bank ${target.resolution.bank}: ${res.createdPages} page(s) created · ${res.retainedPages} page(s) retained${res.configSynced ? ' · bank config synced' : ''}.`
    }
    if (action === 'daemon') {
      const sub = (String(options.query ?? 'status').trim() || 'status').toLowerCase()
      if (!['status', 'start', 'stop'].includes(sub)) {
        return `Refused: unknown daemon subcommand "${sub}". Use /hindsight daemon [status|start|stop].`
      }
      const target = resolveRuntimeTarget(cwd)
      const baseOpts = {
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        apiPort: target.effective.apiPort ?? 9077,
        daemonIdleTimeout: target.effective.daemonIdleTimeout,
        daemonProfile: target.effective.daemonProfile,
        embedPackagePath: target.effective.embedPackagePath ?? process.env.HINDSIGHT_EMBED_PACKAGE_PATH,
        embedVersion: target.effective.embedVersion ?? process.env.HINDSIGHT_EMBED_VERSION,
      }
      if (sub === 'status') {
        const health = await requestHindsight({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: liveTokenProvider(cwd),
          path: '/health',
          timeoutMs: 1500,
          retry: false,
        })
        const running = Boolean(health.ok)
        if (options.json === true) {
          return JSON.stringify({
            running,
            mode: target.server.mode,
            apiUrl: target.server.apiUrl,
            profile: baseOpts.daemonProfile ?? DEFAULT_DAEMON_PROFILE,
            status: health.status,
            version: health.data?.version ?? null,
            error: running ? null : health.error,
          }, null, 2)
        }
        return running
          ? `Hindsight daemon running — ${target.server.apiUrl} (${target.server.mode}${health.data?.version ? ` · v${health.data.version}` : ''})`
          : `Hindsight daemon stopped — ${target.server.apiUrl} (${target.server.mode}${health.error ? ` · ${health.error}` : ''})`
      }
      if (target.server.mode !== 'daemon' && !isLoopbackUrl(target.server.apiUrl)) {
        return `Refused: /hindsight daemon ${sub} only manages local daemon servers (current: ${target.server.apiUrl}, mode ${target.server.mode}).`
      }
      if (sub === 'start') {
        const res = await ensureDaemonAwake({ ...baseOpts, waitMs: 3000 })
        if (!res.ok) {
          // A cold daemon loads its local models for ~1 min before it answers
          // /health; reporting that window as a failure sent users into a
          // restart loop that killed the instance they had just started.
          if (res.starting) {
            if (res.spawned) record({ event: 'daemon_started', harness: 'dsh', apiUrl: target.server.apiUrl })
            if (options.json === true) return JSON.stringify({ action: 'start', apiUrl: target.server.apiUrl, ...res }, null, 2)
            return res.spawned
              ? `Hindsight daemon starting at ${target.server.apiUrl} — a cold start loads local models (about a minute). Run /hindsight daemon status to check readiness.`
              : `Hindsight daemon is still starting at ${target.server.apiUrl}. Run /hindsight daemon status to check readiness.`
          }
          return `Daemon failed to start: ${res.error}`
        }
        if (res.spawned) record({ event: 'daemon_started', harness: 'dsh', apiUrl: target.server.apiUrl })
        if (options.json === true) return JSON.stringify({ action: 'start', apiUrl: target.server.apiUrl, ...res }, null, 2)
        return res.spawned
          ? `Hindsight daemon started at ${target.server.apiUrl}.`
          : `Hindsight daemon is already running at ${target.server.apiUrl}.`
      }
      const res = await stopLocalDaemon({ ...baseOpts, waitMs: 3000 })
      if (!res.ok) return `Daemon failed to stop: ${res.error}`
      if (options.json === true) return JSON.stringify({ action: 'stop', apiUrl: target.server.apiUrl, ...res }, null, 2)
      return res.alreadyStopped
        ? `Hindsight daemon was already stopped at ${target.server.apiUrl}.`
        : `Hindsight daemon stopped at ${target.server.apiUrl}.`
    }
    if (action === 'probe') {
      const integration = findIntegration()
      const lane = resolveActiveLane(settings, integration)
      if (lane === 'missing-external') {
        return 'Hindsight memory layer not installed: add @vectorize-io/hindsight-coding-agents to this profile first, or set memoryLane: auto for the built-in engine.'
      }
      if (lane === 'off') {
        return 'Hindsight memory is disabled (memoryLane: off).'
      }
      const target = resolveRuntimeTarget(cwd)
      const tokenProvider = liveTokenProvider(cwd)
      const probe = await withDaemonWake(target, 4000, () => probeServer({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider,
        bankId: target.resolution.bank,
        timeoutMs: 4000,
      }))
      return `Hindsight server (${lane}) — ${formatProbe(probe)}\n  ${target.server.apiUrl} · bank ${target.resolution.bank} (${target.resolution.source})${target.server.tokenSet ? '' : ' · no token configured'}`
    }
    if (action === 'suggest') {
      return formatSuggestion(await buildStatus(settings, stats, governor, cwd, options.sessionId, { skipProbe: true }))
    }
    const status = await buildStatus(settings, stats, governor, cwd, options.sessionId)
    if (options.json === true) return JSON.stringify(status, null, 2)
    return formatStatus(status)
  }

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.tools.register({
      name: 'hindsight_tuner',
      description:
        'Inspect the Hindsight project-memory engine and budget governor in this profile: reachability, the effective shared config (environment, harness, paths/banks sections), token budget and per-turn recall cost, invalid values, and a read-only budget suggestion. This tool does not modify the shared config unless the user explicitly enabled allowAgentWrites in the bundle config; ask them to run /hindsight tune or /hindsight revert instead. Returns a short text report.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: settings.allowAgentWrites ? ACTIONS : READ_ACTIONS,
            description:
              'status: health, effective config, and this session\'s injection budget. probe: reachability check without reading the journal. suggest: read-only cap/recall recommendation. tune/revert/enable/disable only when allowAgentWrites is enabled.',
          },
          overwrite: {
            type: 'boolean',
            description: 'Agent-write mode only: on tune, replace values that already exist instead of respecting the user\'s choice.',
          },
          dryRun: {
            type: 'boolean',
            description: 'Agent-write mode only: report the tune diff without writing the config file.',
          },
          json: {
            type: 'boolean',
            description: 'status only: return the machine-readable status object as JSON instead of the text report.',
          },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const action = typeof args?.action === 'string' ? args.action : 'status'
        if (!ACTIONS.includes(action)) {
          return `Unknown action "${action}". Use ${ACTIONS.join(', ')}.`
        }
        if (args?.json === true && action !== 'status') {
          return 'hindsight_tuner: json is only valid with status.'
        }
        if (args?.overwrite !== undefined && action !== 'tune') {
          return 'hindsight_tuner: overwrite is only valid with tune.'
        }
        if (args?.dryRun === true && !['tune', 'revert'].includes(action)) {
          return 'hindsight_tuner: dryRun is only valid with tune or revert.'
        }
        try {
          return await runAction(action, {
            cwd: exec?.agent?.session?.header?.cwd,
            sessionId: exec?.agent?.session?.header?.id,
            viaTool: true,
            json: args?.json === true,
            overwrite: typeof args?.overwrite === 'boolean' ? args.overwrite : undefined,
            dryRun: args?.dryRun === true,
          })
        } catch (error) {
          return `hindsight_tuner ${action} failed: ${String(error?.message ?? error)}`
        }
      },
    })

    const activeLane = resolveActiveLane(settings, findIntegration())
    const enableBuiltinTools = settings.builtinTools === true || (settings.builtinTools === 'auto' && activeLane === 'builtin')
    if (enableBuiltinTools) registerHindsightTools(toolCtx, settings)
  })

  ctx.inject(['commands'], (commandCtx) => {
    try {
      commandCtx.commands.register({
        name: 'hindsight',
        description: COMMAND_DESCRIPTION,
        async handler(invocation) {
          const parts = String(invocation?.rawInput ?? '').trim().split(/\s+/).filter(Boolean)
          const action = parts.shift() || 'status'
          if (!COMMAND_ACTIONS.includes(action)) {
            return { kind: 'error', text: `Unknown action "${action}". Use ${COMMAND_ACTIONS.join(', ')}.` }
          }
          const acceptsQuery = ['config', 'docs', 'forget', 'ops', 'pages', 'read', 'recall', 'reflect', 'retain', 'export', 'import', 'daemon', 'facts', 'preview'].includes(action)
          const flags = parseCommandFlags(parts, { allowPositional: acceptsQuery })
          if (flags.unknown) {
            return { kind: 'error', text: `Unknown option "${flags.unknown}". Use --dry-run, --overwrite, --unset, --cap N, --limit N, --project <id>, --days N, --confirm, --current-scope, --all-projects, or --json.` }
          }
          if ((flags.overwrite || flags.cap !== undefined) && action !== 'tune') {
            return { kind: 'error', text: 'Options --overwrite and --cap are only valid for tune.' }
          }
          if (flags.unset && action !== 'config') {
            return { kind: 'error', text: 'Option --unset is only valid for config.' }
          }
          if (flags.global && action !== 'retain') {
            return { kind: 'error', text: 'Option --global is only valid for retain.' }
          }
          if (flags.allProjects && action !== 'facts') {
            return { kind: 'error', text: 'Option --all-projects is only valid for facts seed.' }
          }
          if (flags.project !== undefined && action !== 'facts') {
            return { kind: 'error', text: 'Option --project is only valid for facts list or facts seed.' }
          }
          if (flags.confirm && action !== 'facts') {
            return { kind: 'error', text: 'Option --confirm is only valid for facts prune.' }
          }
          if (flags.currentScope && action !== 'facts') {
            return { kind: 'error', text: 'Option --current-scope is only valid for facts.' }
          }
          if (flags.days !== undefined && action !== 'facts') {
            return { kind: 'error', text: 'Option --days is only valid for facts prune.' }
          }
          if (flags.limit !== undefined && !['init', 'sync', 'seed', 'pages', 'recall', 'docs', 'ops', 'facts'].includes(action)) {
            return { kind: 'error', text: 'Option --limit is only valid for init, sync, seed, pages, recall, docs, ops, or facts.' }
          }
          if (flags.dryRun && !['tune', 'revert', 'survey', 'config', 'facts'].includes(action)) {
            return { kind: 'error', text: 'Option --dry-run is only valid for tune, revert, survey, config, or facts.' }
          }
          if (flags.json && !['status', 'stats', 'config', 'sync', 'survey', 'docs', 'forget', 'consolidate', 'ops', 'read', 'export', 'import', 'daemon', 'facts', 'preview'].includes(action)) {
            return { kind: 'error', text: 'Option --json is only valid for status, stats, config, sync, survey, docs, forget, consolidate, ops, read, export, import, daemon, facts, or preview.' }
          }
          try {
            const text = await runAction(action, {
              cwd: invocation?.agent?.session?.header?.cwd,
              sessionId: invocation?.agent?.session?.header?.id,
              dryRun: flags.dryRun === true,
              allProjects: flags.allProjects === true,
              project: flags.project,
              days: flags.days,
              confirm: flags.confirm === true,
              currentScope: flags.currentScope === true,
              overwrite: flags.overwrite ? true : undefined,
              unset: flags.unset === true,
              global: flags.global === true,
              cap: flags.cap,
              limit: flags.limit,
              query: flags.positional.join(' '),
              json: flags.json === true,
            })
            const isError = /^(?:Refused:|Config failed:|Init failed|Sync failed|Survey failed|Docs failed|Forget failed|Consolidate failed|Ops failed|Read failed|Export failed|Import failed|Daemon failed|Seed failed:|Pages failed|Recall failed|Reflect failed|Preview failed|Retain failed|Stats failed|Facts failed|fact prune failed|fact seed (?:reconcile )?failed)/.test(text)
            return { kind: isError ? 'error' : 'success', text }
          } catch (error) {
            return { kind: 'error', text: String(error?.message ?? error) }
          }
        },
      })
    } catch (error) {
      record({ event: 'command_failed', error: String(error?.message ?? error) })
    }
  })
}

function parseCommandFlags(parts, { allowPositional = false } = {}) {
  const flags = { positional: [] }
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === '--dry-run') flags.dryRun = true
    else if (part === '--overwrite') flags.overwrite = true
    else if (part === '--global') flags.global = true
    else if (part === '--all-projects') flags.allProjects = true
    else if (part === '--confirm') flags.confirm = true
    else if (part === '--current-scope') flags.currentScope = true
    else if (part === '--days') {
      const raw = index + 1 < parts.length && !parts[index + 1].startsWith('--') ? parts[++index] : ''
      flags.days = raw.trim() === '' ? Number.NaN : Number(raw)
    } else if (part.startsWith('--days=')) {
      const raw = part.slice('--days='.length)
      flags.days = raw.trim() === '' ? Number.NaN : Number(raw)
    }
    else if (part === '--project') {
      flags.project = index + 1 < parts.length && !parts[index + 1].startsWith('--') ? parts[++index] : ''
    } else if (part.startsWith('--project=')) {
      flags.project = part.slice('--project='.length)
    }
    else if (part === '--unset') flags.unset = true
    else if (part === '--json') flags.json = true
    else if (part === '--cap') {
      const raw = index + 1 < parts.length && !parts[index + 1].startsWith('--') ? parts[++index] : ''
      flags.cap = raw.trim() === '' ? Number.NaN : Number(raw)
    } else if (part.startsWith('--cap=')) {
      const raw = part.slice('--cap='.length)
      flags.cap = raw.trim() === '' ? Number.NaN : Number(raw)
    } else if (part === '--limit') {
      const raw = index + 1 < parts.length && !parts[index + 1].startsWith('--') ? parts[++index] : ''
      flags.limit = raw.trim() === '' ? Number.NaN : Number(raw)
    } else if (part.startsWith('--limit=')) {
      const raw = part.slice('--limit='.length)
      flags.limit = raw.trim() === '' ? Number.NaN : Number(raw)
    } else if (!part.startsWith('-') && allowPositional) {
      flags.positional.push(part)
    } else flags.unknown = part
  }
  return flags
}

/**
 * Value validation for the shared Hindsight config.
 *
 * The upstream loader is forgiving: an unknown enum falls back to a default, an
 * out-of-range number is used as-is, and a wrong type is merged into the config
 * that every harness reads. That means one bad agent-written value can silently
 * change behaviour for Claude Code, Codex and DSH at once. This module is the
 * single place that knows what each key accepts, so the tuner can refuse to
 * write a bad value and can explain a bad value that is already on disk.
 */

import { isLoopbackUrl } from './local-api.js'
import {
  normalizeUtilityAlpha,
  normalizeUtilityWeights,
  UTILITY_LIMITS,
  UTILITY_WEIGHT_KEYS,
  VIEW_POLICY_VALUES,
} from './governor/utility.js'
import { SCENARIO_NAMES, SCENARIO_TIER_NAMES } from './scenario.js'

/** Enumerations the integration itself resolves (see resolveAutoInject & co.). */
export const AUTO_INJECT_MODES = ['reflect', 'pages', 'recall', 'none']
export const OBSERVATION_SCOPE_MODES = ['shared', 'combined', 'per_tag', 'all_combinations', 'per_source']
// This local-only checkout forbids the cloud API; only an explicit local
// self-hosted server or the managed daemon is a valid mode.
export const SERVER_MODES = ['self-hosted', 'daemon']
export const REFLECT_BUDGETS = ['low', 'mid', 'high']
export const PAGE_TRIGGER_TYPES = ['threshold', 'cron', 'manual', 'none']
export const GIT_INGEST_VALUES = ['auto', 'commits', 'off', 'none', 'true', 'false', '1', '0', 'yes', 'no', 'on']

const isInteger = (value) => typeof value === 'number' && Number.isInteger(value)

/** Rules for the four keys the lean preset writes. */
// The timeout has no upstream cap (`raw.injectTimeoutMs || 7000`), so the bound
// here is only the plugin's own safety window; a slow self-hosted server may
// legitimately need more than two minutes.
export const PRESET_RULES = {
  autoInject: { kind: 'enum', values: AUTO_INJECT_MODES },
  injectTimeoutMs: { kind: 'integer', min: 1000, max: 600000 },
  observationScopes: { kind: 'scopes' },
  recallMaxTokens: { kind: 'integer', min: 100, max: 1000000 },
}

function describe(rule) {
  if (rule.kind === 'enum') return `one of ${rule.values.join('|')}`
  if (rule.kind === 'integer') return `an integer ${rule.min}..${rule.max}`
  if (rule.kind === 'number') return `a number ${rule.min}..${rule.max}`
  if (rule.kind === 'utilityWeights') {
    return `an object with the weights ${UTILITY_WEIGHT_KEYS.join(', ')} (each ${UTILITY_LIMITS.weights.min}..${UTILITY_LIMITS.weights.max})`
  }
  if (rule.kind === 'scopes') return `one of ${OBSERVATION_SCOPE_MODES.join('|')}, or a list of scope groups like [["per_source"]]`
  if (rule.kind === 'boolean') return 'true or false'
  if (rule.kind === 'string') return 'a non-empty string'
  if (rule.kind === 'anyString') return 'a string'
  if (rule.kind === 'gitIngest') return 'a boolean or auto|commits|off|none'
  if (rule.kind === 'url') return 'an http:// or https:// URL'
  if (rule.kind === 'localUrl') return 'a loopback http:// or https:// URL (localhost, 127.0.0.0/8, or ::1)'
  if (rule.kind === 'stringList') return 'a list of non-empty strings'
  return 'a valid value'
}

function check(rule, value) {
  if (rule.kind === 'enum') {
    return typeof value === 'string' && rule.values.includes(value)
      ? null
      : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'scopes') {
    // Upstream resolveObservationScopes accepts a named mode or an explicit list
    // of scope groups, so a config using the list form is valid, not broken.
    if (typeof value === 'string') {
      return OBSERVATION_SCOPE_MODES.includes(value) ? null : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
    }
    if (Array.isArray(value) && value.length > 0) {
      const ok = value.every((group) => Array.isArray(group) && group.length > 0
        && group.every((scope) => typeof scope === 'string' && scope.trim() !== ''))
      return ok ? null : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
    }
    return `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'integer') {
    return isInteger(value) && value >= rule.min && value <= rule.max
      ? null
      : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'number') {
    return typeof value === 'number' && Number.isFinite(value) && value >= rule.min && value <= rule.max
      ? null
      : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'utilityWeights') {
    // The normalizer merges missing keys over the defaults (a valid partial map
    // is an ablation choice), and reports unknown/out-of-range/mistyped keys.
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return `expected ${describe(rule)}, got ${JSON.stringify(value)}`
    }
    const { issues } = normalizeUtilityWeights(value)
    return issues.length === 0 ? null : issues[0].message
  }
  if (rule.kind === 'boolean') {
    return typeof value === 'boolean' ? null : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'string') {
    return typeof value === 'string' && value.length > 0
      ? null
      : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'anyString') {
    return typeof value === 'string'
      ? null
      : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'gitIngest') {
    if (typeof value === 'boolean') return null
    if (typeof value === 'string' && GIT_INGEST_VALUES.includes(value.trim().toLowerCase())) return null
    return `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'url') {
    if (typeof value !== 'string' || value.length === 0) return `expected ${describe(rule)}, got ${JSON.stringify(value)}`
    try {
      const parsed = new URL(value)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? null
        : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
    } catch {
      return `expected ${describe(rule)}, got ${JSON.stringify(value)}`
    }
  }
  if (rule.kind === 'localUrl') {
    return typeof value === 'string' && isLoopbackUrl(value)
      ? null
      : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  if (rule.kind === 'stringList') {
    const ok = Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '')
    return ok ? null : `expected ${describe(rule)}, got ${JSON.stringify(value)}`
  }
  return null
}

/**
 * Validate the bundle settings that become the preset. Invalid entries are
 * reported and dropped from the preset: a typo must not reach the shared file.
 */
export function validateSettings(settings) {
  const issues = []
  const preset = []
  const pairs = [
    ['autoInject', settings.autoInject],
    ['injectTimeoutMs', settings.injectTimeoutMs],
    ['observationScopes', settings.observationScopes],
    ['recallMaxTokens', settings.recallMaxTokens],
  ]
  for (const [name, value] of pairs) {
    const error = check(PRESET_RULES[name], value)
    if (error) {
      issues.push({ field: name, value, message: error })
      continue
    }
    preset.push([name === 'recallMaxTokens' ? 'recallOptions.max_tokens' : name, value])
  }

  if (!isInteger(settings.maxInjectTokens) || settings.maxInjectTokens < 0 || settings.maxInjectTokens > 64000) {
    issues.push({
      field: 'maxInjectTokens',
      value: settings.maxInjectTokens,
      message: 'expected an integer 0..64000 (0 turns the cap off; a tiny cap drops the recall instead of exceeding it)',
    })
  }
  if (typeof settings.sourceKind !== 'string' || !settings.sourceKind.startsWith('plugin:')) {
    issues.push({ field: 'sourceKind', value: settings.sourceKind, message: 'expected a plugin:* source kind' })
  }
  if (!['fast', 'calibrated', 'accurate'].includes(settings.tokenBudgetMode)) {
    issues.push({ field: 'tokenBudgetMode', value: settings.tokenBudgetMode, message: 'expected fast, calibrated or accurate' })
  }
  const policy = settings.budgetPolicy ?? 'off'
  if (!['off', 'adaptive', 'scenario'].includes(policy)) {
    issues.push({ field: 'budgetPolicy', value: settings.budgetPolicy, message: 'expected off, adaptive or scenario' })
  }
  // Scenario tiers are validated on the raw value too: a misspelled scenario or
  // tier must be reported, not silently replaced by the default table.
  if (settings.scenarioTiers !== undefined) {
    const scenarioTiers = settings.scenarioTiers
    if (scenarioTiers === null || typeof scenarioTiers !== 'object' || Array.isArray(scenarioTiers)) {
      issues.push({
        field: 'scenarioTiers',
        value: scenarioTiers,
        message: `expected an object mapping scenario -> ${SCENARIO_TIER_NAMES.join('|')} (scenarios: ${SCENARIO_NAMES.join(', ')})`,
      })
    } else {
      for (const [rawScenario, rawTier] of Object.entries(scenarioTiers)) {
        // Matching is case-insensitive because the applied form is normalized
        // the same way: `{ Debug: 'Deep' }` is a valid spelling, not a typo.
        const scenario = String(rawScenario).toLowerCase()
        const tier = typeof rawTier === 'string' ? rawTier.toLowerCase() : rawTier
        if (!SCENARIO_NAMES.includes(scenario)) {
          issues.push({ field: 'scenarioTiers', value: rawScenario, message: `unknown scenario; expected one of ${SCENARIO_NAMES.join(', ')}` })
        } else if (!SCENARIO_TIER_NAMES.includes(tier)) {
          issues.push({ field: 'scenarioTiers', value: scenarioTiers, message: `expected ${SCENARIO_TIER_NAMES.join('|')} for '${scenario}', got ${JSON.stringify(rawTier)}` })
        }
      }
    }
  }
  const tiers = settings.budgetTiers === undefined ? { light: 800, normal: 1600, deep: 3000 } : settings.budgetTiers
  const validTierMap = tiers !== null && typeof tiers === 'object' && !Array.isArray(tiers)
  const tierIssue = !validTierMap || ['light', 'normal', 'deep'].find((name) => {
    const value = tiers[name]
    return !isInteger(value) || value < 1 || value > 64000
  })
  if (tierIssue || !(tiers.light <= tiers.normal && tiers.normal <= tiers.deep)) {
    issues.push({
      field: 'budgetTiers',
      value: settings.budgetTiers,
      message: 'expected light <= normal <= deep, each an integer 1..64000',
    })
  }
  const repeatPolicy = settings.repeatPolicy ?? 'inject'
  if (!['inject', 'skip'].includes(repeatPolicy)) {
    issues.push({ field: 'repeatPolicy', value: settings.repeatPolicy, message: 'expected inject or skip' })
  }
  const repeatThreshold = settings.repeatThreshold ?? 0.9
  if (typeof repeatThreshold !== 'number' || !Number.isFinite(repeatThreshold) || repeatThreshold < 0.5 || repeatThreshold > 1) {
    issues.push({ field: 'repeatThreshold', value: settings.repeatThreshold, message: 'expected a number 0.5..1' })
  }
  // Layered retrieval changes which reads happen on a turn, so it is opt-in and
  // a typo must be reported instead of being guessed at: `legacy` is the only
  // behaviour-preserving fallback. The unified deadline is a boolean because it
  // only bounds existing reads; the decision trace is normalized here and
  // consumed by the observability workstream.
  const retrievalPolicy = settings.retrievalPolicy ?? 'legacy'
  if (!['legacy', 'adaptive', 'hierarchy'].includes(retrievalPolicy)) {
    issues.push({ field: 'retrievalPolicy', value: settings.retrievalPolicy, message: 'expected legacy, adaptive or hierarchy' })
  }
  // `normalizeConfig` always supplies both booleans; the undefined guard keeps
  // direct `validateSettings({...})` callers (tests, older hosts) from being
  // told about a key they never set, matching how `verifyReminder` is treated.
  if (settings.unifiedDeadline !== undefined && typeof settings.unifiedDeadline !== 'boolean') {
    issues.push({ field: 'unifiedDeadline', value: settings.unifiedDeadline, message: 'expected a boolean' })
  }
  if (settings.decisionTrace !== undefined && typeof settings.decisionTrace !== 'boolean') {
    issues.push({ field: 'decisionTrace', value: settings.decisionTrace, message: 'expected a boolean' })
  }
  // Decision-trace retention is bounded by *count* (one segment is 1 MB and that
  // stays an internal writer constant). An out-of-range count must be reported
  // and reset by apply() rather than silently clamped by the writer, so an
  // experiment cannot run with a different retention bound than it recorded.
  // The upper bound mirrors `MAX_TRACE_SEGMENTS` in lib/observability/trace.js;
  // it is duplicated here because validate.js is imported by config-file.js and
  // importing the writer would create a module cycle.
  if (settings.decisionTraceSegments !== undefined
    && (!isInteger(settings.decisionTraceSegments) || settings.decisionTraceSegments < 1 || settings.decisionTraceSegments > 10)) {
    issues.push({
      field: 'decisionTraceSegments',
      value: settings.decisionTraceSegments,
      message: 'expected an integer between 1 and 10',
    })
  }
  // v0.25 evidence-checked facts: explicit-only writes, but a typo must be
  // reported rather than silently disabling the tool/command surface.
  if (settings.factRegistry !== undefined && typeof settings.factRegistry !== 'boolean') {
    issues.push({ field: 'factRegistry', value: settings.factRegistry, message: 'expected a boolean' })
  }
  if (settings.hierarchyReadAhead !== undefined && typeof settings.hierarchyReadAhead !== 'boolean') {
    issues.push({ field: 'hierarchyReadAhead', value: settings.hierarchyReadAhead, message: 'expected a boolean' })
  }
  if (settings.hierarchyEvidenceFloorPct !== undefined
    && (!Number.isInteger(settings.hierarchyEvidenceFloorPct)
      || settings.hierarchyEvidenceFloorPct < 0
      || settings.hierarchyEvidenceFloorPct > 60)) {
    issues.push({ field: 'hierarchyEvidenceFloorPct', value: settings.hierarchyEvidenceFloorPct, message: 'expected an integer between 0 and 60' })
  }
  if (settings.hierarchySummaryTokens !== undefined
    && (!Number.isInteger(settings.hierarchySummaryTokens) || settings.hierarchySummaryTokens < 10 || settings.hierarchySummaryTokens > 80)) {
    issues.push({ field: 'hierarchySummaryTokens', value: settings.hierarchySummaryTokens, message: 'expected an integer between 10 and 80' })
  }
  if (settings.hierarchyStructureDetail !== undefined && !['full', 'slim'].includes(settings.hierarchyStructureDetail)) {
    issues.push({ field: 'hierarchyStructureDetail', value: settings.hierarchyStructureDetail, message: 'expected full or slim' })
  }
  if (settings.hierarchyPageLimit !== undefined
    && (!Number.isInteger(settings.hierarchyPageLimit) || settings.hierarchyPageLimit < 1 || settings.hierarchyPageLimit > 10)) {
    issues.push({ field: 'hierarchyPageLimit', value: settings.hierarchyPageLimit, message: 'expected an integer between 1 and 10' })
  }
  if (settings.hierarchyEvidenceNegation !== undefined && typeof settings.hierarchyEvidenceNegation !== 'boolean') {
    issues.push({ field: 'hierarchyEvidenceNegation', value: settings.hierarchyEvidenceNegation, message: 'expected a boolean' })
  }
  if (settings.hierarchyEvidenceRank !== undefined && !['overlap', 'idf', 'semantic'].includes(settings.hierarchyEvidenceRank)) {
    issues.push({ field: 'hierarchyEvidenceRank', value: settings.hierarchyEvidenceRank, message: 'expected overlap or idf' })
  }

  if (settings.verifyReminder !== undefined && typeof settings.verifyReminder !== 'boolean') {
    issues.push({ field: 'verifyReminder', value: settings.verifyReminder, message: 'expected a boolean' })
  }
  // The cross-project preference block is capped separately from the whole-turn
  // ceiling: a hard token ceiling plus a share of the chosen tier budget, so a
  // shared preference bank can never crowd out the current project's recall.
  if (!isInteger(settings.globalBankMaxTokens) || settings.globalBankMaxTokens < 100 || settings.globalBankMaxTokens > 4000) {
    issues.push({
      field: 'globalBankMaxTokens',
      value: settings.globalBankMaxTokens,
      message: 'expected an integer 100..4000 (hard ceiling for the global preference block)',
    })
  }
  if (!isInteger(settings.globalBankMaxSharePct) || settings.globalBankMaxSharePct < 5 || settings.globalBankMaxSharePct > 50) {
    issues.push({
      field: 'globalBankMaxSharePct',
      value: settings.globalBankMaxSharePct,
      message: 'expected an integer 5..50 (share of the turn tier budget the global block may use)',
    })
  }
  // The view policy is value-laden: budgeted and utility selection can change
  // which facts a model sees, so it must be opted into explicitly rather than
  // guessed from a typo. A bad value falls back to truncate and is reported,
  // never half-applied.
  const viewPolicy = settings.viewPolicy ?? 'truncate'
  if (!VIEW_POLICY_VALUES.includes(viewPolicy)) {
    issues.push({ field: 'viewPolicy', value: settings.viewPolicy, message: 'expected truncate, budgeted, utility or hierarchy' })
  }
  // v0.26 utility compiler knobs. These are the ablation parameters, so a
  // broken value must be reported and reset rather than silently change what an
  // A/B arm did. Undefined is valid for direct validateSettings callers: the
  // normalizers then supply the documented defaults.
  const alphaCheck = normalizeUtilityAlpha(settings.utilityAlpha)
  for (const issue of alphaCheck.issues) {
    issues.push({ field: 'utilityAlpha', value: settings.utilityAlpha, message: issue.message })
  }
  const weightsCheck = normalizeUtilityWeights(settings.utilityWeights)
  for (const issue of weightsCheck.issues) {
    issues.push({ field: 'utilityWeights', value: settings.utilityWeights, message: issue.message })
  }
  const viewContextMessages = settings.viewContextMessages ?? 8
  if (!isInteger(viewContextMessages) || viewContextMessages < 1 || viewContextMessages > 40) {
    issues.push({ field: 'viewContextMessages', value: settings.viewContextMessages, message: 'expected an integer 1..40' })
  }
  if (settings.memoryLane !== undefined && !['auto', 'builtin', 'external', 'off'].includes(settings.memoryLane)) {
    issues.push({ field: 'memoryLane', value: settings.memoryLane, message: 'expected auto, builtin, external or off' })
  }
  if (settings.builtinTools !== undefined && settings.builtinTools !== 'auto' && typeof settings.builtinTools !== 'boolean') {
    issues.push({ field: 'builtinTools', value: settings.builtinTools, message: 'expected auto, true or false' })
  }
  if (settings.allowMemoryRetain !== undefined && typeof settings.allowMemoryRetain !== 'boolean') {
    issues.push({ field: 'allowMemoryRetain', value: settings.allowMemoryRetain, message: 'expected a boolean' })
  }
  // Session retains are queued in a durable outbox by default; the pair is part of
  // the bundle row so a read-only or air-gapped profile can opt back into the old
  // in-memory queue and bound the retry budget explicitly.
  if (settings.retainOutbox !== undefined && typeof settings.retainOutbox !== 'boolean') {
    issues.push({ field: 'retainOutbox', value: settings.retainOutbox, message: 'expected a boolean' })
  }
  if (settings.retainOutboxMaxRetries !== undefined
    && (!isInteger(settings.retainOutboxMaxRetries) || settings.retainOutboxMaxRetries < 1 || settings.retainOutboxMaxRetries > 20)) {
    issues.push({ field: 'retainOutboxMaxRetries', value: settings.retainOutboxMaxRetries, message: 'expected an integer 1..20' })
  }
  if (settings.autoSeed !== undefined && typeof settings.autoSeed !== 'boolean') {
    issues.push({ field: 'autoSeed', value: settings.autoSeed, message: 'expected a boolean' })
  }
  if (settings.prewarmDaemon !== undefined && typeof settings.prewarmDaemon !== 'boolean') {
    issues.push({ field: 'prewarmDaemon', value: settings.prewarmDaemon, message: 'expected a boolean' })
  }
  return { issues, preset }
}

export const CONFIG_RULES = {
  autoInject: PRESET_RULES.autoInject,
  observationScopes: { kind: 'scopes' },
  serverMode: { kind: 'enum', values: SERVER_MODES },
  apiUrl: { kind: 'localUrl' },
  apiToken: { kind: 'anyString' },
  injectTimeoutMs: { kind: 'integer', min: 1000, max: 600000 },
  // Turn-time recall keeps the injection deadline by default; these two raise it
  // for the recall path and for the explicit recall tool without slowing a turn.
  recallTimeoutMs: { kind: 'integer', min: 1000, max: 600000 },
  recallToolTimeoutMs: { kind: 'integer', min: 1000, max: 600000 },
  reflectTimeoutMs: { kind: 'integer', min: 1000, max: 600000 },
  reflectToolTimeoutMs: { kind: 'integer', min: 1000, max: 600000 },
  reflectBudget: { kind: 'enum', values: REFLECT_BUDGETS },
  apiPort: { kind: 'integer', min: 1, max: 65535 },
  daemonIdleTimeout: { kind: 'integer', min: 0, max: 86400 },
  maxParallelRetains: { kind: 'integer', min: 1, max: 64 },
  pageRefreshEveryTurns: { kind: 'integer', min: 1, max: 1000 },
  // `raw.surveyRefreshCommits ?? 20` keeps 0, which means "re-survey every
  // commit", so 0 is a deliberate value rather than a missing one.
  surveyRefreshCommits: { kind: 'integer', min: 0, max: 10000 },
  // Upstream has no hard caps for these two; only values it would silently
  // replace (0 via `|| default`) or negatives are treated as broken.
  pageSearchLimit: { kind: 'integer', min: 1, max: 1000 },
  // v0.24 bounded adaptive retrieval: an opt-in layered router, the unified
  // turn deadline, and the durable decision trace switch.
  retrievalPolicy: { kind: 'enum', values: ['legacy', 'adaptive', 'hierarchy'] },
  unifiedDeadline: { kind: 'boolean' },
  hierarchyReadAhead: { kind: 'boolean' },
  hierarchyEvidenceFloorPct: { kind: 'integer', min: 0, max: 60 },
  hierarchyPageLimit: { kind: 'integer', min: 1, max: 10 },
  hierarchyStructureDetail: { kind: 'enum', values: ['full', 'slim'] },
  hierarchySummaryTokens: { kind: 'integer', min: 10, max: 80 },
  hierarchyEvidenceRank: { kind: 'enum', values: ['overlap', 'idf', 'semantic'] },
  hierarchyEvidenceNegation: { kind: 'boolean' },
  decisionTrace: { kind: 'boolean' },
  decisionTraceSegments: { kind: 'integer', min: 1, max: 10 },
  factRegistry: { kind: 'boolean' },
  // v0.26 utility context compiler: priority exponent and feature weights are
  // the ablation knobs. They are bundle-row/env settings, but a shared config
  // may carry a copied row, so the accepted keys are validated here too.
  utilityAlpha: { kind: 'number', min: UTILITY_LIMITS.alpha.min, max: UTILITY_LIMITS.alpha.max },
  utilityWeights: { kind: 'utilityWeights' },
  seedLimit: { kind: 'integer', min: 1, max: 100000 },
  'recallOptions.max_tokens': { kind: 'integer', min: 100, max: 1000000 },
  disabled: { kind: 'boolean' },
  dynamicBankId: { kind: 'boolean' },
  resolveWorktrees: { kind: 'boolean' },
  optInOnly: { kind: 'boolean' },
  optInPaths: { kind: 'stringList' },
  retainTags: { kind: 'stringList' },
  retainSessions: { kind: 'boolean' },
  // Session retains are written to a durable outbox before dispatch; the retry
  // ceiling bounds how long an unreachable backend keeps a deck of operations.
  retainOutbox: { kind: 'boolean' },
  retainOutboxMaxRetries: { kind: 'integer', min: 1, max: 20 },
  autoReflect: { kind: 'boolean' },
  autoSeed: { kind: 'boolean' },
  codebaseSurvey: { kind: 'boolean' },
  autoUpdate: { kind: 'boolean' },
  manageBankConfig: { kind: 'boolean' },
  gitIngest: { kind: 'gitIngest' },
  pageTriggerType: { kind: 'enum', values: PAGE_TRIGGER_TYPES },
  pageTriggerCron: { kind: 'string' },
  retainExtractionMode: { kind: 'string' },
  daemonProfile: { kind: 'string' },
  embedVersion: { kind: 'string' },
  embedPackagePath: { kind: 'string' },
  toolGuideExtra: { kind: 'anyString' },
  bankId: { kind: 'string' },
  bankIdTemplate: { kind: 'string' },
  globalBankId: { kind: 'string' },
  globalBankRecall: { kind: 'boolean' },
  // The lane honors a shared-config override for the cross-project block, so a
  // hand-edited value must be reported like every other accepted key instead of
  // being silently clamped. Bounds match the bundle-row validation above.
  globalBankMaxTokens: { kind: 'integer', min: 100, max: 4000 },
  globalBankMaxSharePct: { kind: 'integer', min: 5, max: 50 },
}

/**
 * Check an already-effective config. Only keys with an unambiguous contract are
 * checked; free-form maps (`banks`, `paths`, `mapPathToBank`) are not judged.
 */
export function validateConfig(config) {
  const issues = []
  if (!config || typeof config !== 'object' || Array.isArray(config)) return issues
  for (const [path, rule] of Object.entries(CONFIG_RULES)) {
    const parts = path.split('.')
    let value = config
    for (const part of parts) {
      if (value === null || typeof value !== 'object') { value = undefined; break }
      value = value[part]
    }
    if (value === undefined) continue
    const error = check(rule, value)
    if (error) issues.push({ path, value, message: error })
  }
  return issues
}

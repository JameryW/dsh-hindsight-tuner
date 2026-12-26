/**
 * Diagnostic status, budget suggestion, and mutation report formatters.
 *
 * Pure formatting and read-only status interpretation separated from `index.js`
 * so the plugin entrypoint stays compact and readable.
 */

import { getPath } from './config-file.js'
import { diagPath } from './diagnostics.js'
import { DEFAULT_SCENARIO_TIERS, SCENARIO_NAMES } from './scenario.js'
import { FALLBACK_MARGIN, percentile } from './tokens.js'

export const TESTED_INTEGRATION = { line: '0.8', version: '0.8.7' }
export const ACCEPTED_INTEGRATION_LINES = ['0.9', '0.10']
const STALE_FAILURE_MS = 15 * 60_000

export function originOf(url) {
  try {
    return new URL(String(url)).origin.toLowerCase()
  } catch {
    return String(url ?? '').replace(/\/+$/, '').toLowerCase()
  }
}

export function detailMessage(text) {
  if (!text) return ''
  try {
    const parsed = JSON.parse(text)
    const message = parsed?.detail ?? parsed?.message ?? parsed?.error
    if (typeof message === 'string' && message.length > 0) return message
  } catch {
    // Not JSON; show the body itself.
  }
  return text
}

export function describeKind(kind) {
  if (kind === 'ok') return 'present'
  if (kind === 'missing') return 'absent, created on first tune'
  return `unreadable${kind === 'invalid' ? ' JSON' : ''}`
}

export function formatProbe(probe) {
  if (!probe) return 'not checked'
  if (probe.ok) return 'bank reachable'
  if (probe.status === 0) return `unreachable — ${probe.error}`
  const detail = probe.detail ? detailMessage(probe.detail).replace(/\s+/g, ' ').slice(0, 140) : ''
  if (probe.status === 401 || probe.status === 403) {
    return `${probe.status} authentication failed${detail ? ` — ${detail}` : ''}`
  }
  if (probe.status === 404) return `404 — the bank does not exist yet${detail ? ` (${detail})` : ''}`
  if (probe.status === 429) return '429 — rate limited by the server'
  return `${probe.status}${detail ? ` — ${detail}` : ''}`
}

export function formatPreset(preset) {
  return [
    `autoInject=${preset.autoInject ?? 'unset'}`,
    `injectTimeoutMs=${preset.injectTimeoutMs ?? 'unset'}`,
    `observationScopes=${preset.observationScopes ?? 'unset'}`,
    `recall.max_tokens=${preset.recallMaxTokens ?? 'unset'}`,
  ].join(' · ')
}

export function presetDrift(actual, desired) {
  const pairs = [
    ['autoInject', actual.autoInject, desired.autoInject],
    ['injectTimeoutMs', actual.injectTimeoutMs, desired.injectTimeoutMs],
    ['observationScopes', actual.observationScopes, desired.observationScopes],
    ['recallOptions.max_tokens', actual.recallMaxTokens, desired.recallMaxTokens],
  ]
  return pairs
    .filter(([, have, want]) => have !== want)
    .map(([key, have, want]) => `${key} ${have ?? 'unset'} ≠ ${want}`)
}

export function formatLayers(layers, preset) {
  const effective = layers.config
  const rows = [
    ['autoInject', effective.autoInject],
    ['injectTimeoutMs', effective.injectTimeoutMs],
    ['observationScopes', effective.observationScopes],
    ['recallOptions.max_tokens', getPath(effective, 'recallOptions.max_tokens')],
  ]
  const drift = rows
    .filter(([key, value]) => value !== undefined && value !== preset[key === 'recallOptions.max_tokens' ? 'recallMaxTokens' : key])
    .map(([key, value]) => `${key}=${value}`)
  const parts = []
  if (layers.sections?.length > 0) parts.push(`sections ${layers.sections.join(', ')}`)
  if (layers.harnessKeys?.length > 0) parts.push('harnesses.dsh read')
  if (layers.envKeys?.length > 0) parts.push(`env ${layers.envKeys.join(', ')}`)
  if (drift.length > 0) parts.push(`overrides ${drift.join(' · ')}`)
  return parts.length > 0 ? `  layers   ${parts.join(' · ')}` : null
}

export function formatActivity(activity, history = null, tokenRatio = 0.3, activeLane = null) {
  const ratio = Number.isFinite(tokenRatio) && tokenRatio >= 0.22 && tokenRatio <= 1.10 ? tokenRatio : 0.3
  const builtin = history?.builtin
  const hasBuiltin = Boolean(
    builtin && (
      builtin.injected > 0
      || builtin.pagesOk > 0
      || builtin.recallOk > 0
      || builtin.reflectOk > 0
      || builtin.retainOk > 0
      || builtin.seedOk > 0
      || builtin.forgetsOk > 0
      || builtin.consolidateOk > 0
      || builtin.errors > 0
    ),
  )
  const renderBuiltin = () => {
    const parts = []
    if (builtin.injected > 0) parts.push(`inject_ok ${builtin.injected}`)
    if (builtin.pagesOk > 0) parts.push(`pages_ok ${builtin.pagesOk}`)
    if (builtin.recallOk > 0) parts.push(`recall_ok ${builtin.recallOk}`)
    if (builtin.reflectOk > 0) parts.push(`reflect_ok ${builtin.reflectOk}`)
    if (builtin.retainOk > 0) parts.push(`retain_ok ${builtin.retainOk}`)
    if (builtin.seedOk > 0) parts.push(`seed_ok ${builtin.seedOk}`)
    if (builtin.forgetsOk > 0) parts.push(`forget_ok ${builtin.forgetsOk}`)
    if (builtin.consolidateOk > 0) parts.push(`consolidate_ok ${builtin.consolidateOk}`)
    if (builtin.errors > 0) parts.push(`errors ${builtin.errors}${builtin.lastFailure?.ts ? ` (last ${formatAge(Date.now() - Date.parse(builtin.lastFailure.ts))})` : ''}`)
    if (builtin.lastInject) parts.push(`last inject ~${Math.ceil(builtin.lastInject.chars * ratio)} tok`)
    return `24h (built-in): ${parts.join(' · ')}`
  }

  if (activeLane === 'builtin') {
    if (hasBuiltin) return renderBuiltin()
    return history?.exists ? '24h (built-in): nothing recorded' : 'no Hindsight journal yet'
  }
  if (!activity.exists || activity.scanned === 0) {
    if (hasBuiltin) return renderBuiltin()
    return activity.exists ? '24h: nothing recorded' : 'no Hindsight journal yet'
  }
  if (activity.error) return activity.error
  const entries = Object.entries(activity.recent ?? {}).sort((left, right) => right[1] - left[1])
  if (entries.length === 0 && activity.authFailures === 0 && activity.foreignFailures === 0 && hasBuiltin) {
    return renderBuiltin()
  }
  const parts = entries.slice(0, 5).map(([event, count]) => `${event} ${count}`)
  if (activity.authFailures > 0) parts.push(`auth failures ${activity.authFailures}`)
  if (activity.foreignFailures > 0) parts.push(`${activity.foreignFailures} failures to another server (old process)`)
  const banks = Object.entries(activity.banks ?? {}).sort((left, right) => right[1] - left[1])
  if (banks.length > 1) parts.push(`banks ${banks.slice(0, 2).map(([bank, count]) => `${bank} ${count}`).join(', ')}`)
  if (activity.lastInject) parts.push(`last inject ~${activity.lastInject.tokens} tok`)
  return parts.length > 0 ? `24h: ${parts.join(' · ')}` : '24h: nothing recorded'
}

export function memoryMetrics(activity, history = null, activeLane = null) {
  const recent = activity?.recent ?? {}
  const extInjected = recent.inject_ok ?? 0
  const isBuiltin = activeLane === 'builtin'
  const unchanged = isBuiltin ? null : (recent.inject_unchanged ?? 0)
  const builtin = history?.builtin
  const injected = isBuiltin
    ? (builtin?.injected ?? 0)
    : (extInjected > 0 ? extInjected : (builtin?.injected ?? 0))
  const attempts = injected + (unchanged ?? 0)
  const pagesOk = isBuiltin
    ? (builtin?.pagesOk ?? 0)
    : ((recent.pages_ok ?? 0) > 0 ? recent.pages_ok : (builtin?.pagesOk ?? 0))
  const extErrors = (recent.pages_failed ?? 0) + (recent.retain_failed ?? 0) + (recent.reflect_failed ?? 0)
  const serverErrors = isBuiltin ? (builtin?.errors ?? 0) : (extErrors + (builtin?.errors ?? 0))
  return {
    windowHours: 24,
    lane: activeLane,
    builtin: isBuiltin,
    injected,
    unchanged,
    // The external integration can rewrite an unchanged recall into a no-op; the
    // built-in lane only records what was actually delivered, so a "freshness"
    // ratio would be a constant 100% and say nothing. Omit it instead.
    refreshPct: !isBuiltin && attempts > 0 ? Math.round((injected / attempts) * 1000) / 10 : null,
    pagesOk,
    serverErrors,
    lastErrorAt: builtin?.lastFailure?.ts ?? null,
    lastErrorEndpoint: builtin?.lastFailure?.endpoint ?? null,
  }
}

export function formatMemory(memory) {
  if (!memory) return null
  const errors = `${memory.serverErrors} server errors`
  if (memory.builtin) {
    const last = memory.lastErrorAt
      ? ` (last ${formatAge(Date.now() - Date.parse(memory.lastErrorAt))}${memory.lastErrorEndpoint ? ` to ${originOf(memory.lastErrorEndpoint)}` : ''})`
      : ''
    return `24h (built-in): ${memory.injected} recalls injected · ${errors}${last}`
  }
  if (memory.refreshPct === null) return null
  return `24h: ${memory.refreshPct}% of recalls were fresh (${memory.injected} injected / ${memory.unchanged} unchanged) · ${errors}`
}

export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown age'
  if (ms < 60_000) return 'under a minute ago'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  return `${Math.round(ms / 3_600_000)}h ago`
}

export function staleProcess(status) {
  const activeLane = status.lane?.active
  const builtinFail = status.history?.builtin?.lastFailure
  const useBuiltin = activeLane === 'builtin' && Boolean(builtinFail?.endpoint)
  const seen = useBuiltin
    ? builtinFail.endpoint
    : (status.activity?.lastFailure?.endpoint ?? status.activity?.lastEndpoint)
  if (!seen) return null
  const failedAt = Date.parse((useBuiltin ? builtinFail?.ts : status.activity?.lastFailure?.ts) ?? '')
  if (!Number.isFinite(failedAt)) return null
  const expected = originOf(status.server.apiUrl)
  // Only a success that names the configured origin proves the running
  // process switched. Missing endpoint metadata cannot prove it.
  const successOnExpected = (success) => {
    const endpoint = success?.endpoint
    if (typeof endpoint !== 'string' || !endpoint.trim()) return Number.NaN
    if (!expected || originOf(endpoint) !== expected) return Number.NaN
    return Date.parse(success?.ts ?? '')
  }
  const extSucceededAt = successOnExpected(status.activity?.lastSuccess)
  const builtinSucceededAt = successOnExpected(status.history?.builtin?.lastSuccess)
  const succeededAt = Math.max(
    Number.isFinite(extSucceededAt) ? extSucceededAt : -Infinity,
    Number.isFinite(builtinSucceededAt) ? builtinSucceededAt : -Infinity,
  )
  if (Number.isFinite(succeededAt) && succeededAt > failedAt) return null
  const ageMs = Date.now() - failedAt
  if (ageMs < 0 || ageMs > STALE_FAILURE_MS) return null
  if (!expected || originOf(seen) === expected) return null
  return {
    seen: originOf(seen),
    expected,
    event: useBuiltin ? (builtinFail.event ?? null) : (status.activity?.lastFailure?.event ?? null),
    bank: useBuiltin ? (builtinFail.bank ?? null) : (status.activity?.lastBank ?? null),
    ageMs,
  }
}

export function hintFor(status) {
  const probe = status.probe
  const activeLane = status.lane?.active
  if (activeLane === 'missing-external') {
    return 'The Hindsight memory bundle is not installed in this profile: add @vectorize-io/hindsight-coding-agents, or set memoryLane: auto for the built-in engine, then run /hindsight probe.'
  }
  if (activeLane === 'off') {
    return 'Hindsight memory governance is turned off by memoryLane: off; set memoryLane: auto to re-enable.'
  }
  if (status.server.disabled) {
    return status.server.disabledReason === 'optInOnly excludes this directory'
      ? 'This directory is outside optInOnly/optInPaths, so Hindsight will not inject here; add the path or remove optInOnly.'
      : 'Hindsight is disabled in the shared config (disabled: true); clear that key to turn memory back on.'
  }
  if (status.configIssues.length > 0) {
    return 'The shared config contains values the integration does not accept: it silently falls back for enums and types, and uses out-of-range numbers as they are. Fix the invalid lines above (or run /hindsight tune) before trusting this report.'
  }
  if (status.server?.blockedRemote) {
    return 'A remote Hindsight endpoint was configured but ignored: this checkout only allows loopback daemon traffic. Remove "apiUrl" or point it at http://127.0.0.1:9077.'
  }
  if (probe?.status === 0 && /local-only/.test(String(probe.error ?? ''))) {
    return 'Cloud API access is disabled by the local-only policy. Set "serverMode": "daemon" (or a loopback "apiUrl"), start hindsight-embed, then run /hindsight probe.'
  }
  if (status.settingsIssues.length > 0) {
    return 'This bundle has invalid settings, so they were not written. Fix the row in cordis.patch.yml, then run /hindsight tune.'
  }
  if (status.stale) {
    return `The newest journal failure targets ${status.stale.seen}, but the effective config points at ${status.stale.expected}: the running DSH process loaded the old config. Restart DSH so the integration re-reads it.`
  }
  if (probe?.status === 401 || probe?.status === 403) {
    return 'The server rejected the token. Set "apiToken" in the shared config or HINDSIGHT_API_TOKEN, then run /hindsight probe to confirm — it is re-read on the next rejected request.'
  }
  if (probe && probe.status === 0) {
    return `The server is unreachable. For daemon mode, start hindsight-embed on ${status.server.apiUrl}.`
  }
  if (probe?.status === 404) {
    return activeLane === 'builtin'
      ? 'The bank does not exist yet; run /hindsight init or /hindsight seed (or enable autoSeed) to populate it.'
      : 'The bank does not exist yet; the first session on this repository creates it by seeding git history.'
  }
  if (probe?.status === 429) {
    return 'The server rate-limited this probe; retry /hindsight probe shortly.'
  }
  if (probe && probe.status >= 500) {
    return `The server reported ${probe.status}. Check the hosted status page or your self-hosted instance, then retry /hindsight probe.`
  }
  if (!status.server.tokenSet && status.server.mode === 'cloud') {
    return 'No API token is configured, so Cloud calls fail with 401. Add "apiToken" to the shared config or set HINDSIGHT_API_TOKEN, then run /hindsight probe.'
  }
  if (status.tuneError) {
    return `Automatic tuning failed (${status.tuneError}). Fix the permission or file error above, then run /hindsight tune.`
  }
  if (status.budget.prestepErrors > 0) {
    return `${status.budget.prestepErrors} pre-step(s) failed inside the plugin and passed through ungoverned; inspect tuner.jsonl (prestep_error) before trusting the budget.`
  }
  if (activeLane === 'external' && status.budget.turns === 0 && status.budget.preSteps > 0 && status.budget.injectSinceBoot) {
    return 'The journal shows Hindsight injections since this process started, but none reached this hook: another pre-step listener is wrapping it. Restart DSH or check bundle order, then check /hindsight again.'
  }
  if (probe?.ok) {
    return activeLane === 'builtin'
      ? 'Memory is reachable (built-in engine). Use /hindsight seed to ingest git commits if the bank is cold.'
      : 'Memory is reachable. A cold bank seeds git history on the first session; pages appear as they consolidate.'
  }
  return 'Run /hindsight tune to apply the lean profile, or inspect the config path above.'
}

export function formatCompat(compat) {
  if (!compat.version) return `version unreadable (this release is tested with ${compat.tested})`
  if (compat.compatible === null) return `${compat.version} (this release is tested with ${compat.tested})`
  if (compat.status === 'tested') return `${compat.version} (tested line ${TESTED_INTEGRATION.line}.x)`
  if (compat.status === 'accepted') {
    return `${compat.version} (accepted ${ACCEPTED_INTEGRATION_LINES.join('/')}.x line; CI-tested with ${TESTED_INTEGRATION.line}.x only)`
  }
  return `${compat.version} — outside the supported ${TESTED_INTEGRATION.line}.x–${ACCEPTED_INTEGRATION_LINES[ACCEPTED_INTEGRATION_LINES.length - 1]}.x lines; the pre-step contract is private to that package, rerun npm test before trusting the budget`
}

export function formatTokens(tokens) {
  if (tokens.mode === 'calibrated') {
    const calibration = tokens.samples > 0 && Number.isFinite(tokens.p50)
      ? ` · calibrated/fast p50 ${tokens.p50.toFixed(2)}× p95 ${tokens.p95.toFixed(2)}× (n=${tokens.samples})`
      : ''
    return `calibrated BPE estimate (built-in, zero-dependency)${calibration}`
  }
  if (tokens.mode !== 'accurate') return 'fast estimate (CJK 1/char, other 0.28/char)'
  const head = tokens.ready
    ? `accurate: ${tokens.name}`
    : `accurate requested, no external tokenizer installed — fast ×${FALLBACK_MARGIN}`
  const calibration = tokens.samples > 0 && Number.isFinite(tokens.p50)
    ? ` · fast/accurate p50 ${tokens.p50.toFixed(2)}× p95 ${tokens.p95.toFixed(2)}× (n=${tokens.samples})`
    : ''
  return `${head}${calibration}`
}

export function formatTier(budget) {
  const tiers = budget.tiers ?? {}
  const table = `${tiers.light ?? '?'}/${tiers.normal ?? '?'}/${tiers.deep ?? '?'} (light/normal/deep)`
  const last = budget.tier
  if (budget.policy === 'scenario') {
    const overrides = scenarioOverrides(budget)
    if (!last) return `scenario ${table}${overrides} · no recall yet`
    const used = Number.isFinite(last.budget) ? last.budget : last.ceiling
    const wanted = Number.isFinite(last.requested) ? `; ~${last.requested} wanted` : ''
    return `scenario ${table}${overrides} · last ${last.scenario ?? '?'} → ${last.name} ${used} (${last.reason}${wanted})`
  }
  if (budget.policy !== 'adaptive') return 'tier off'
  if (!last) return `adaptive ${table} · no recall yet`
  const used = Number.isFinite(last.budget) ? last.budget : last.ceiling
  const wanted = Number.isFinite(last.requested) ? `; ~${last.requested} wanted` : ''
  return `adaptive ${table} · last ${last.name} ${used} (${last.reason}${wanted})`
}

function scenarioOverrides(budget) {
  const tiers = budget.scenarioTiers ?? {}
  const changed = SCENARIO_NAMES.filter((scenario) => tiers[scenario] && tiers[scenario] !== DEFAULT_SCENARIO_TIERS[scenario])
  return changed.length > 0
    ? ` · overrides ${changed.map((scenario) => `${scenario}=${tiers[scenario]}`).join(', ')}`
    : ''
}

export function formatScenarios(budget) {
  if (budget.policy !== 'scenario') return ''
  const counts = Object.entries(budget.scenarios ?? {}).sort((left, right) => right[1] - left[1])
  return counts.length > 0
    ? ` · scenarios ${counts.map(([scenario, count]) => `${scenario} ${count}`).join(', ')}`
    : ''
}

export function formatRepeat(budget) {
  if (budget.repeatPolicy !== 'skip') return 'repeat inject'
  const threshold = Math.round((budget.repeatThreshold ?? 0.9) * 100)
  const last = Number.isFinite(budget.lastRepeat) && budget.lastRepeat > 0
    ? ` · last ${Math.round(budget.lastRepeat * 100)}% repeat`
    : ''
  const reentered = budget.reentered > 0 ? ` · re-entered ${budget.reentered}` : ''
  const deltas = budget.deltas > 0 ? ` · deltas ${budget.deltas}` : ''
  return `repeat skip ≥${threshold}% · skipped ${budget.repeatSkips}${last}${reentered}${deltas}`
}

export function formatSavings(budget) {
  const trimmed = budget.trimmedTokens ?? 0
  const saved = (budget.savedTokens ?? 0) + (budget.deltaSaved ?? 0)
  const parts = []
  if (trimmed > 0) parts.push(`trimmed ~${trimmed} tok (not delivered)`)
  if (saved > 0) parts.push(`saved ~${saved} tok (repeat/delta)`)
  return parts.length > 0 ? ` · ${parts.join(' · ')}` : ''
}

/**
 * One line for the cross-project preference bank.
 *
 * The block has its own hard ceiling and a share of the chosen tier budget, and
 * the cap applies even when the whole turn would fit. That makes the caps worth
 * printing even before anything was cut: a 20% share of a light tier is 160
 * tokens, and a user who never sees that number cannot tell a too-small share
 * from a global bank that never recalled anything. Omitted entirely until the
 * shared config names a global bank or a block was actually capped, because
 * every profile carries default ceilings and advertising them for a feature
 * that is not configured is noise.
 */
export function formatGlobalPref(status) {
  const pref = status?.injection?.globalPref
  const budget = status?.budget ?? {}
  const capped = Number.isFinite(budget.globalPrefCapped) ? budget.globalPrefCapped : 0
  const saved = Number.isFinite(budget.globalPrefSavedTokens) ? budget.globalPrefSavedTokens : 0
  const bank = typeof pref?.bank === 'string' && pref.bank.trim() ? pref.bank.trim() : null
  if (!bank && capped === 0 && saved === 0) return null
  const caps = []
  if (Number.isFinite(pref?.maxTokens)) caps.push(`cap ${pref.maxTokens} tok`)
  if (Number.isFinite(pref?.maxSharePct)) caps.push(`share ${pref.maxSharePct}% of tier`)
  const usage = []
  if (capped > 0) usage.push(`capped ${capped}`)
  if (saved > 0) usage.push(`saved ~${saved} tok`)
  const parts = [
    bank ? `bank ${bank}` : 'no global bank configured',
    pref?.recall === false ? 'recall off' : null,
    caps.length > 0 ? caps.join(' · ') : null,
    usage.length > 0 ? usage.join(' · ') : null,
  ].filter(Boolean)
  return `  global   ${parts.join(' · ')}`
}

export function formatTune(result) {
  const heading = result.dryRun ? 'Would tune' : 'Tuned'
  const lines = [`${heading} ${result.path} (${result.fileExisted ? 'existing' : 'new file'})`]
  for (const change of result.changed) {
    const from = change.from === null ? 'unset' : JSON.stringify(change.from)
    lines.push(`  ${result.dryRun ? '~' : '+'} ${change.path}: ${from} → ${JSON.stringify(change.to)}`)
  }
  for (const kept of result.kept) lines.push(`  = ${kept.path}: already ${JSON.stringify(kept.value)}`)
  if (result.changed.length === 0) lines.push('  nothing to change')
  if (result.backupPath) lines.push(`  backup ${result.backupPath}`)
  if (result.dryRun) {
    lines.push('  (dry run: no file was changed)')
  } else if (result.changed.length > 0) {
    lines.push('  behavioural keys take effect for new sessions; apiToken is re-read on the next rejected request.')
    lines.push('  undo: /hindsight revert (removes only the keys above).')
  }
  return lines.join('\n')
}

export function formatRevert(result) {
  const heading = result.dryRun ? 'Would revert' : 'Reverted'
  if (result.reverted.length === 0) {
    const lines = [`${heading} — nothing to undo in ${result.path}`]
    for (const skipped of result.skipped) {
      lines.push(`  ! ${skipped.path}: changed since the plugin wrote it (now ${JSON.stringify(skipped.current)}), left alone`)
    }
    if (!result.dryRun) {
      lines.push('  auto-tune is now off for new processes; /hindsight enable turns it back on.')
    }
    return lines.join('\n')
  }
  const lines = [`${heading} ${result.path}`]
  for (const entry of result.reverted) {
    lines.push(`  - ${entry.path}${entry.restored === null ? ' (removed)' : ` → ${JSON.stringify(entry.restored)}`}`)
  }
  for (const skipped of result.skipped) {
    lines.push(`  ! ${skipped.path}: changed since the plugin wrote it (now ${JSON.stringify(skipped.current)}), left alone`)
  }
  if (result.backupPath) lines.push(`  backup ${result.backupPath}`)
  if (result.dryRun) lines.push('  (dry run: no file was changed)')
  else lines.push('  auto-tune is now off for new processes; /hindsight enable turns it back on.')
  return lines.join('\n')
}

export function formatLaneLine(status) {
  const lane = status.lane?.active
  if (lane === 'builtin') {
    return `  lane     built-in Hindsight engine (standalone · tools ${status.lane.tools ? 'on' : 'off'})`
  }
  if (lane === 'external') {
    return `  lane     external @vectorize-io/hindsight-coding-agents ${status.integration.version ?? ''}`.trimEnd()
  }
  if (lane === 'missing-external') {
    return '  lane     external required (not installed; set memoryLane: auto for built-in)'
  }
  if (lane === 'off') {
    return '  lane     off (memoryLane: off)'
  }
  return null
}

/** Status-safe copy of one journal-derived label (single line, bounded). */
function insightLabel(value, max = 80) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, max) : null
}

function insightCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * Up to three additive status lines exposing the v0.24/v0.25 record-only
 * journal families: retrieval routing/deadlines, memory views + decision traces,
 * and fact registry counters.
 *
 * These are counts and labels only. The journal never stores claim, prompt or
 * recall bodies in these families, and this formatter only reads the documented
 * fields (action/mode/policyVersion/viewId prefix/tokens/counters), so status
 * cannot leak memory text through the insight block. Each line appears only
 * when its data exists, which keeps the output for a pre-v0.24 journal
 * byte-identical to earlier releases.
 */
export function formatStatusInsights(insights) {
  if (!insights || typeof insights !== 'object') return []
  const lines = []

  const retrieval = insights.retrieval ?? {}
  const policyCounts = retrieval.policyCounts && typeof retrieval.policyCounts === 'object'
    ? retrieval.policyCounts
    : {}
  const routed = Object.values(policyCounts).reduce((sum, count) => sum + insightCount(count), 0)
  const lastPolicy = retrieval.lastRetrievalPolicy ?? null
  const deadlines = retrieval.deadlines ?? {}
  const deadlineCount = insightCount(deadlines.count)
  if (lastPolicy || routed > 0 || deadlineCount > 0) {
    const parts = []
    if (lastPolicy) {
      const action = insightLabel(lastPolicy.action, 24)
      const reason = insightLabel(lastPolicy.reason, 80)
      const policyVersion = insightLabel(lastPolicy.policyVersion, 60)
      const head = [action, reason, policyVersion ? `(${policyVersion})` : null].filter(Boolean).join(' ')
      if (head) parts.push(`last ${head}`)
    }
    if (routed > 0) parts.push(`${routed} routed`)
    if (deadlineCount > 0) {
      let detail = `${deadlineCount} deadline(s)`
      const expired = insightCount(deadlines.expiredCount)
      const maxElapsed = typeof deadlines.maxElapsedMs === 'number' && Number.isFinite(deadlines.maxElapsedMs) && deadlines.maxElapsedMs > 0
        ? Math.round(deadlines.maxElapsedMs)
        : 0
      if (expired > 0) detail += `, ${expired} expired`
      if (maxElapsed > 0) detail += `, max ~${maxElapsed}ms`
      parts.push(detail)
    }
    if (parts.length > 0) lines.push(`  ${'routing'.padEnd(8)} ${parts.join(' · ')}`)
  }

  // Hierarchy turns get their own line so the routing line above stays
  // byte-identical for journals that never opted in.
  const hierarchy = retrieval.hierarchy ?? {}
  const hierarchyTurns = insightCount(hierarchy.turns)
  const hierarchyViews = insightCount(hierarchy.views)
  if (hierarchyTurns > 0 || hierarchyViews > 0) {
    const parts = []
    if (hierarchyTurns > 0) parts.push(`${hierarchyTurns} turn(s)`)
    const grains = hierarchy.grains && typeof hierarchy.grains === 'object' ? hierarchy.grains : {}
    const grainParts = Object.entries(grains)
      .filter(([, count]) => insightCount(count) > 0)
      .slice(0, 4)
      .map(([grain, count]) => `${insightLabel(grain, 16) ?? 'other'} ${insightCount(count)}`)
    if (grainParts.length > 0) parts.push(grainParts.join(' / '))
    const attached = insightCount(hierarchy.attached)
    const unattached = insightCount(hierarchy.unattached)
    if (attached > 0 || unattached > 0) parts.push(`attached ${attached} · unattached ${unattached}`)
    const hits = insightCount(hierarchy.hits)
    const views = hierarchyViews
    // A view that kept nothing from the bank search is still a view; say so
    // rather than printing nothing about it.
    if (hits > 0) parts.push(`hits ${hits}${views > 0 ? `/${views} view(s)` : ''}`)
    else if (views > 0) parts.push(`${views} view(s)`)
    const evidenceKept = insightCount(hierarchy.evidenceKept)
    const evidenceDropped = insightCount(hierarchy.evidenceDropped)
    if (evidenceKept > 0 || evidenceDropped > 0) {
      parts.push(evidenceDropped > 0
        ? `evidence ${evidenceKept}/${evidenceKept + evidenceDropped}`
        : `evidence ${evidenceKept}`)
    }
    lines.push(`  ${'hierarchy'.padEnd(8)} ${parts.join(' · ')}`)
  }

  const viewCount = insightCount(insights.views?.count)
  const decisionCount = insightCount(insights.decisions?.count)
  if (viewCount > 0 || decisionCount > 0) {
    const parts = []
    if (viewCount > 0) {
      const detail = []
      const lastView = insights.views?.last ?? null
      if (lastView) {
        const mode = insightLabel(lastView.mode, 16)
        if (mode) detail.push(mode)
        if (typeof lastView.tokens === 'number' && Number.isFinite(lastView.tokens) && lastView.tokens >= 0) {
          detail.push(`~${Math.round(lastView.tokens)} tok`)
        }
        const viewId = insightLabel(lastView.viewId, 8)
        if (viewId) detail.push(viewId)
      }
      parts.push(`${viewCount}${detail.length > 0 ? ` (last ${detail.join(', ')})` : ''}`)
    }
    if (decisionCount > 0) {
      const detail = []
      const lastDecision = insights.decisions?.last ?? null
      if (lastDecision) {
        const action = insightLabel(lastDecision.action, 24)
        if (action) detail.push(action)
        if (typeof lastDecision.propensity === 'number' && Number.isFinite(lastDecision.propensity)) {
          detail.push(`propensity ${lastDecision.propensity}`)
        }
      }
      parts.push(`decisions ${decisionCount}${detail.length > 0 ? ` (last ${detail.join(', ')})` : ''}`)
    }
    lines.push(`  ${'views'.padEnd(8)} ${parts.join(' · ')}`)
  }

  const facts = insights.facts ?? {}
  const added = insightCount(facts.added)
  const promoted = insightCount(facts.promoted)
  const invalidated = insightCount(facts.invalidated)
  const superseded = insightCount(facts.superseded)
  // v0.28: seed/reconcile lifecycle is additive. These are journal counters,
  // not the seed-state file: status can say "this process seeded N" even if a
  // later reconciliation or a corrupt state file changed the durable truth.
  const seeded = insightCount(facts.seeded)
  const removed = insightCount(facts.removed)
  const seedFailed = insightCount(facts.seedFailed)
  const dryRuns = insightCount(facts.dryRuns)
  const hasSeedActivity = seeded > 0
    || removed > 0
    || seedFailed > 0
    || dryRuns > 0
    || facts.lastSeed !== null
  if (added + promoted + invalidated + superseded > 0 || hasSeedActivity) {
    const parts = [`+${added} added`, `${promoted} verified`, `${invalidated} invalidated`]
    if (superseded > 0) parts.push(`${superseded} superseded`)
    if (hasSeedActivity) {
      // When a seed/reconcile ran, always name the successful-seed counter (0
      // is honest); removals are only meaningful once a reconcile happened.
      parts.push(`seeded ${seeded}`)
      if (removed > 0 || facts.lastSeed?.event === 'fact_seed_reconcile') parts.push(`removed ${removed}`)
      if (dryRuns > 0) parts.push(`dry runs ${dryRuns}`)
      if (seedFailed > 0) parts.push(`seed failed ${seedFailed}`)
    }
    lines.push(`  ${'facts'.padEnd(8)} ${parts.join(' · ')}`)
  }

  return lines
}

/** Compact byte count for the trace status line: B, KB or MB, one decimal max. */
function formatTraceBytes(bytes) {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.round((value / 1024) * 10) / 10} KB`
  return `${Math.round((value / (1024 * 1024)) * 10) / 10} MB`
}

/** One safe, bounded path for status: single line, control-free, tail-clipped. */
function formatStatusPath(value, max = 96) {
  if (typeof value !== 'string' || value.trim() === '') return '?'
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return '?'
  return cleaned.length <= max ? cleaned : `…${cleaned.slice(-(max - 1))}`
}

/**
 * Optional additive `trace` status line: how much decision-trace evidence is on
 * disk and where it lives.
 *
 * Input is the read-only `summarizeTraceStorage()` result (lib/observability/
 * trace.js), attached by status as `status.trace`; a `{ storage }` wrapper is
 * also accepted so a later status shape can nest it without breaking this
 * formatter. The line is emitted only when there is actual evidence
 * (`totalBytes > 0`) — an absent trace block, a missing directory, an empty
 * file, or an error-only summary adds nothing, so a journal without trace data
 * renders byte-identically to older releases. Paths are sanitized and bounded:
 * status is prose, and a trace directory is an operator-supplied path.
 */
export function formatStatusTrace(trace) {
  if (!trace || typeof trace !== 'object') return []
  const storage = trace.storage && typeof trace.storage === 'object' ? trace.storage : trace
  const totalBytes = typeof storage.totalBytes === 'number' && Number.isFinite(storage.totalBytes) && storage.totalBytes > 0
    ? Math.floor(storage.totalBytes)
    : 0
  if (totalBytes <= 0) return []
  const segments = Number.isInteger(storage.segments) && storage.segments > 0 ? storage.segments : 0
  const maxSegments = Number.isInteger(storage.maxSegments) && storage.maxSegments > 0 ? storage.maxSegments : 10
  return [
    `  ${'trace'.padEnd(8)} ${segments} segment(s) · ${formatTraceBytes(totalBytes)} (max ${maxSegments}) · ${formatStatusPath(storage.dir)}`,
  ]
}

/**
 * Fact-registry headroom line (v0.35).
 *
 * Why: the registry is a bounded 500-fact / 2 MiB store, so headroom, verified
 * count and terminal debt were only visible by running an explicit tool. This
 * adds one read-only status line when the registry is non-empty or the bank has
 * tracked seeded documents. Inputs are aggregates only; no claim/evidence text
 * is accepted or printed.
 *
 * @param {{registry?: object, seed?: object}|null|undefined} facts
 * @returns {string[]} zero or one aligned status line
 */
export function formatStatusFacts(facts) {
  if (!facts || typeof facts !== 'object') return []
  const registry = facts.registry && typeof facts.registry === 'object' ? facts.registry : null
  const seed = facts.seed && typeof facts.seed === 'object' ? facts.seed : null
  const total = registry && Number.isInteger(registry.total) && registry.total > 0 ? registry.total : 0
  const tracked = seed && Number.isInteger(seed.tracked) && seed.tracked > 0 ? seed.tracked : 0
  if (total <= 0 && tracked <= 0) return []
  const parts = []
  if (total > 0) {
    const maxFacts = Number.isInteger(registry.maxFacts) && registry.maxFacts > 0 ? registry.maxFacts : 500
    const verified = Number.isInteger(registry.verified) && registry.verified > 0 ? registry.verified : 0
    const projects = Number.isInteger(registry.projectCount) && registry.projectCount > 0 ? registry.projectCount : 0
    const headroom = Number.isInteger(registry.headroom) ? registry.headroom : Math.max(0, maxFacts - total)
    parts.push(`${total}/${maxFacts}`, `${verified} verified`, `${projects} project(s)`, `headroom ${headroom}`)
    if (registry.nearLimit === true) parts.push('near limit')
  }
  if (tracked > 0) {
    // Seed bookkeeping can drift from the registry (v0.39): a pruned fact
    // leaves an orphan, a non-verified fact is degraded. Only show the suffix
    // when there is something an operator should reconcile.
    let seedPart = `seed ${tracked}`
    const orphaned = Number.isInteger(seed.orphaned) && seed.orphaned > 0 ? seed.orphaned : 0
    const degraded = Number.isInteger(seed.degraded) && seed.degraded > 0 ? seed.degraded : 0
    if (orphaned > 0 || degraded > 0) {
      seedPart += ` (${orphaned} orphaned${degraded > 0 ? `, ${degraded} degraded` : ''})`
    }
    parts.push(seedPart)
  }
  return [`  ${'facts'.padEnd(8)} ${parts.join(' · ')}`]
}

export function formatStatus(status) {
  const activeLane = status.lane?.active
  const state = activeLane === 'missing-external'
    ? 'memory layer not installed'
    : activeLane === 'off' || status.server.disabled
      ? 'disabled'
      : status.probe?.ok
        ? 'reachable'
        : 'memory unavailable'
  const recall = status.budget.session
  const laneLine = formatLaneLine(status)
  const lines = [
    `Hindsight memory — ${state}`,
    ...(laneLine ? [laneLine] : []),
    `  server   ${status.server.apiUrl} (${status.server.mode}) · token ${status.server.tokenSet ? `set (${status.server.tokenSource})` : 'not set'}`,
    '  policy   local-only · cloud API requests are blocked by code',

    ...(status.stale
      ? [`  process  newest journal failure still targets ${status.stale.seen} (${status.stale.event ?? 'failure'}${status.stale.bank ? `, bank ${status.stale.bank}` : ''}, ${formatAge(status.stale.ageMs)}) — the running DSH loaded the old config; restart it`]
      : []),
    `  probe    ${formatProbe(status.probe)}`,
    `  bank     ${status.bank} (${status.bankSource})${status.bankBase ? ` renamed from ${status.bankBase}` : ''}${status.project.source === 'git' ? '' : '  (named from the directory; not shared with a git worktree bank)'}`,
    ...(() => {
      // `/health` green + a bank whose extraction or consolidation is failing was
      // the gap that made status read as healthy while the server disagreed.
      const health = status.health
      if (!health) return []
      const parts = []
      if (health.nodes !== null) parts.push(`nodes ${health.nodes}`)
      if (health.operations?.failed > 0) parts.push(`ops failed ${health.operations.failed}`)
      if (health.operations?.pending > 0) parts.push(`ops pending ${health.operations.pending}`)
      if (health.consolidation?.pending > 0) parts.push(`consolidation pending ${health.consolidation.pending}`)
      if (health.consolidation?.failed > 0) parts.push(`consolidation failed ${health.consolidation.failed}`)
      if (health.pausedMentalModels > 0) parts.push(`paused models ${health.pausedMentalModels}`)
      return parts.length > 0 ? [`  health   ${parts.join(' · ')}`] : []
    })(),
    ...(activeLane === 'builtin' && status.sync && (status.sync.lastGitSha || status.sync.lastSurveyAt)
      ? [
          `  sync     ${[
            status.sync.lastGitSha ? `git ${status.sync.lastGitSha.slice(0, 7)}` : null,
            status.sync.lastSurveyAt ? `surveyed ${formatAge(Date.now() - Date.parse(status.sync.lastSurveyAt))}` : null,
            status.sync.commitsSinceSurvey > 0 ? `${status.sync.commitsSinceSurvey} commits since survey` : null,
          ].filter(Boolean).join(' · ')}`,
        ]
      : []),
    status.bundles.length > 0
      ? `  bundles  ${status.bundles.map((bundle) => `${bundle.name} ${bundle.version}${bundle.enabled ? '' : ' (disabled)'}${bundle.kind && bundle.kind !== 'memory' ? ` [${bundle.kind}]` : ''}`).join(' · ')}`
      : `  bundles  no external memory bundles in this profile${status.bundleProfile ? '' : ` (looked in ${status.bundleRoots.length > 0 ? status.bundleRoots.join(', ') : 'no profile path'})`}`,
    ...(status.compat ? [`  compat   ${formatCompat(status.compat)}`] : []),
    ...(status.runtime
      ? [`  runtime  cordis ${status.runtime.version ?? 'unknown'}${status.runtime.isolateRealm === true ? ' (isolate realm)' : status.runtime.isolateRealm === false ? ' (pre-4.1 realm)' : ''}${status.runtime.rootInclude === false ? ' · root Include missing' : ''}`]
      : []),
    ...(status.legacyTools.length > 0
      ? [`  tools    deprecated page tool name(s) still in this profile's patches: ${status.legacyTools.map((entry) => entry.tool).join(', ')} — use hindsight_search_pages / hindsight_list_pages / hindsight_read_page`]
      : []),
    `  config   ${status.file.path} (${describeKind(status.file.kind)}${status.file.error ? `: ${status.file.error}` : ''})`,
    `  auto     ${status.autoTune ? 'tune on the first session of a new process' : 'off (persisted; /hindsight enable turns it back on)'}`,
    ...(status.tuneError ? [`  tune     auto-tune error: ${status.tuneError}`] : []),
    `  tuning   ${formatPreset(status.preset)}`,
    ...(() => {
      const drift = presetDrift(status.preset, status.desired)
      if (drift.length === 0) return []
      // `tune` refreshes keys the plugin wrote itself and fills missing ones;
      // it replaces a user value only with `overwrite`. Promising that it
      // "applies the preset" implied the stronger behaviour for every key.
      const kept = [
        status.preset.autoInject,
        status.preset.injectTimeoutMs,
        status.preset.observationScopes,
        status.preset.recallMaxTokens,
      ].some((value) => value !== null && value !== undefined && value !== '')
      return [`  drift    ${drift.join(' · ')} — ${kept
        ? '/hindsight tune fills missing keys and refreshes the defaults this plugin wrote; add --overwrite to replace values you set'
        : '/hindsight tune fills these keys'}`]
    })(),
    ...(() => {
      const layers = formatLayers({ config: status.effective, harnessKeys: status.layers.harness, envKeys: status.layers.env, sections: status.layers.sections }, status.desired)
      return layers ? [layers] : []
    })(),
    ...status.settingsIssues.map((issue) => `  invalid  ${issue.field}=${JSON.stringify(issue.value)} (${issue.message}) — not written`),
    ...status.configIssues.map((issue) => `  invalid  ${issue.path}=${JSON.stringify(issue.value)} (${issue.message}) — the integration falls back`),
    `  applied  ${status.applied.length ? `${status.applied.length} keys: ${status.applied.join(', ')}` : 'nothing by this plugin'}${(() => {
      const drifted = status.appliedDrift ?? []
      return drifted.length > 0
        ? ` · diverged: ${drifted.map((row) => `${row.path} (now ${JSON.stringify(row.current)}, applied ${JSON.stringify(row.applied)})`).join(', ')} — revert skips these`
        : ''
    })()}`,
    recall && recall.turns > 0
      ? `  recall   ${recall.turns} turns · last ~${recall.last}${recall.lastInjected !== recall.last ? ` → ~${recall.lastInjected}` : ''} tok · wanted max ~${recall.max} tok · avg ~${Math.round(recall.tokens / recall.turns)} tok · capped ${recall.capped} · skipped ${recall.skipped}${recall.snapshot ? ` · snapshot #${recall.snapshot}` : ''}`
      : '  recall   no Hindsight recall observed in this session yet',
    `  budget   ${status.budget.cap ? `cap ${status.budget.cap} tok/turn` : 'cap off'} · capped ${status.budget.capped} · dropped ${status.budget.dropped} · ${formatTier(status.budget)} · ${formatRepeat(status.budget)}${formatScenarios(status.budget)}${formatSavings(status.budget)}`,
    ...(() => {
      const globalPref = formatGlobalPref(status)
      return globalPref ? [globalPref] : []
    })(),
    `  trust    ${status.budget.verifyReminder ? 'the recall opens with a verify-before-acting reminder (counted in the cap)' : 'injected as-is (verifyReminder off)'}`,
    `  tokens   ${formatTokens(status.tokens)}`,
  ]

  if (status.budget.turns > 0) {
    lines.push(
      status.budget.capped > 0
        ? '  order    outermost hook: a recall in this process passed through the budget'
        : '  order    outermost hook: saw the recall and it was within the ceiling',
    )
  } else if (activeLane === 'external' && status.budget.preSteps > 0 && status.budget.injectSinceBoot) {
    lines.push('  order    WARNING: pre-step ran and DSH logged an injection, but none reached this hook (another listener wrapped it)')
  } else {
    lines.push('  order    outermost hook installed (prepend); confirmed on the first recall')
  }
  if (status.budget.prestepErrors > 0) {
    lines.push(`  errors   WARNING: ${status.budget.prestepErrors} pre-step(s) failed inside the plugin and passed through ungoverned (journal: prestep_error)`)
  }

  const pageLimit = status.effective.pageSearchLimit
  const preferBuiltin = activeLane === 'builtin'
  const observedPages = preferBuiltin && status.history?.builtin?.pages?.events > 0
    ? status.history.builtin.pages
    : (status.activity?.pages?.events > 0 ? status.activity.pages : status.history?.builtin?.pages)
  const pageParts = [`pageSearchLimit=${pageLimit ?? 'unset'}`]
  if (status.effective.recallMaxTokens != null) pageParts.push(`recall max_tokens=${status.effective.recallMaxTokens}`)
  if (observedPages?.events > 0) {
    pageParts.push(`journal ${observedPages.events} injections, max ${observedPages.max} pages`)
    if (pageLimit != null && observedPages.max >= pageLimit) pageParts.push('the limit binds')
  }
  const pageCeilings = [
    pageLimit != null ? 'pageSearchLimit' : null,
    status.effective.recallMaxTokens != null ? 'recall max_tokens' : null,
  ].filter(Boolean)
  lines.push(`  pages    ${pageParts.join(' · ')}${pageCeilings.length > 1 ? '  (two separate ceilings)' : pageCeilings.length === 1 ? '  (one ceiling configured)' : ''}`)

  const sources = Object.entries(status.sources ?? {})
  lines.push(sources.length > 0
    ? `  sources  ${sources.map(([kind, count]) => `${kind} ${count} turns`).join(' · ')}`
    : '  sources  no plugin-injected messages in this session yet')
  if (status.stackTurns > 0) {
    const stackList = (status.lastStack ?? Object.keys(status.sources ?? {})).join(', ') || 'unknown'
    lines.push(`  stack    more than one plugin injects per turn (${status.stackTurns} turns: ${stackList}); their budgets add up — keep one memory lane`)
  }
  if (status.budget.last) {
    lines.push(`  last     cut ~${status.budget.last.before} → ~${status.budget.last.after} tokens`)
  }
  const sessionSaved = (status.budget.trimmedTokens ?? 0) + (status.budget.savedTokens ?? 0) + (status.budget.deltaSaved ?? 0)
  if (
    status.history
    && (
      status.history.capped > status.budget.capped
      || status.history.skipped > status.budget.repeatSkips
      || status.history.totalSaved > sessionSaved
    )
  ) {
    lines.push(`  history  24h across processes: ${status.history.capped} capped · ${status.history.skipped} skipped · saved ~${status.history.totalSaved} tok`)
  }
  lines.push(`  journal  ${activeLane === 'builtin' && status.history?.path ? status.history.path : (status.activity.path ?? diagPath())}`)
  lines.push(`  activity ${formatActivity(status.activity, status.history, status.budget.charRatio, activeLane)}`)
  // Additive record-only families (retrieval/views/decisions/facts). Emitted
  // only when the journal has such events, so older journals format identically.
  lines.push(...formatStatusInsights(status.activity?.insights))
  // Observability block: the optional trace-storage line joins the insights
  // lines. It is additive and only appears when status.trace reports evidence.
  lines.push(...formatStatusTrace(status.trace))
  // Fact-registry headroom block: additive, only when the bounded registry or
  // its local seed bookkeeping has something to report.
  lines.push(...formatStatusFacts(status.facts))
  const memoryLine = formatMemory(status.memory)
  if (memoryLine) lines.push(`  memory   ${memoryLine}`)
  if (status.probe && !status.probe.ok && status.activity.lastInject) {
    lines.push('  note     inject_ok counts what Hindsight sent; while recall fails that is its static tool guide, not project memory')
  }
  lines.push(`  next     ${status.hint}`)
  return lines.join('\n')
}

export function formatSuggestion(status) {
  const preferBuiltin = status.lane?.active === 'builtin'
  const extChars = status.activity.injectSizes ?? []
  const builtinChars = status.history?.builtin?.injectSizes ?? []
  const chars = preferBuiltin && builtinChars.length > 0 ? builtinChars : (extChars.length > 0 ? extChars : builtinChars)
  const measuredRatio = status.budget.charRatio
  const usableRatio = Number.isFinite(measuredRatio) && measuredRatio >= 0.22 && measuredRatio <= 1.10
  const charRatio = usableRatio ? measuredRatio : 0.3
  const seen = chars.map((size) => Math.ceil(size * charRatio))
  const p50 = percentile(seen, 50)
  const p95 = percentile(seen, 95)
  const observed = p95 ?? status.budget.maxTurnTokens ?? 0
  const cap = Math.max(512, Math.min(8000, Math.ceil((observed || 2000) * 1.25)))
  const recall = status.budget.viewPolicy === 'budgeted' ? Math.min(cap, 4000) : Math.min(cap, 2500)
  const lines = ['Hindsight budget suggestion (read-only)']
  if (p95) {
    lines.push(`  observed recall ~${p50} tok p50 · ~${p95} tok p95 (${seen.length} injections, char-based estimate)`)
  } else if (status.budget.maxTurnTokens > 0) {
    lines.push(`  observed recall: this session wanted up to ~${status.budget.maxTurnTokens} tok in one turn`)
  } else {
    lines.push('  no recall measured yet: the suggestion starts from the 2000-token default')
  }
  lines.push(`  cap      maxInjectTokens: ${cap}  (1.25× the p95, clamped 512..8000; current ${status.budget.cap})`)
  if (usableRatio) {
    lines.push(`  density  scaled with ~${measuredRatio} tok/char measured in this process (English prose is ~0.3, code-dense text is higher); the cap above already accounts for it`)
  }
  lines.push(`  recall   recallOptions.max_tokens: ${recall}  (Pages and Recall are separate ceilings; do not make recall larger than the cap by accident)`)
  const observedPages = preferBuiltin && status.history?.builtin?.pages?.events > 0
    ? status.history.builtin.pages
    : (status.activity?.pages?.events > 0 ? status.activity.pages : status.history?.builtin?.pages)
  if (observedPages?.events > 0) {
    const limit = status.effective.pageSearchLimit
    const wanted = Math.max(3, Math.min(20, observedPages.max + 2))
    const state = limit == null ? 'unset' : observedPages.max >= limit ? 'the limit binds' : 'not binding'
    lines.push(`  pages    pageSearchLimit: ${wanted}  (journal max ${observedPages.max} pages per injection; currently ${limit ?? 'unset'}, ${state})`)
  }
  if (p50 && p95) {
    const light = Math.min(p95, Math.max(128, Math.ceil(p50 * 0.9)))
    const normal = Math.min(p95, Math.max(light, Math.ceil((p50 + p95) / 2)))
    lines.push(`  tiers    light ${light} / normal ${normal} / deep ${cap}  (budgetPolicy: adaptive; from the same p50/p95, never above the cap)`)
  }
  if (status.budget.policy !== 'scenario') {
    lines.push('  scenario budgetPolicy: scenario maps turn state (compaction, first turn, continuation, repeat, cut) and the prompt signal (debug/edit/review/question) to light/normal/deep; opt-in, tune one case with scenarioTiers')
  }
  if (status.effective.autoInject !== 'pages') {
    lines.push('  pages    autoInject: pages injects stored pages without a synthesis pass; prefer it for coding sessions')
  }
  lines.push('  apply    set these in the bundle config (cordis.patch.yml), or use /hindsight tune --cap N for this session only')
  lines.push('  why      a cap near the p95 keeps most turns intact while a rare huge recall is trimmed instead of dominating the window')
  return lines.join('\n')
}

export function formatBankStats(bankId, statsRes, pagesRes) {
  const lines = [`Hindsight bank inventory — ${bankId}`]
  if (statsRes?.ok && statsRes.stats) {
    const s = statsRes.stats
    const nodes = s.total_nodes ?? s.nodes ?? s.memory_count ?? null
    const obs = s.total_observations ?? s.observations ?? null
    const links = s.total_links ?? s.links ?? null
    const parts = []
    if (nodes != null) parts.push(`nodes ${nodes}`)
    if (obs != null) parts.push(`observations ${obs}`)
    if (links != null) parts.push(`links ${links}`)
    if (parts.length > 0) lines.push(`  memories ${parts.join(' · ')}`)
    if (s.nodes_by_fact_type && typeof s.nodes_by_fact_type === 'object') {
      const types = Object.entries(s.nodes_by_fact_type).map(([k, v]) => `${k} ${v}`).join(' · ')
      if (types) lines.push(`  types    ${types}`)
    }
    const pending = s.pending_operations ?? s.pending_consolidation ?? null
    if (pending != null) lines.push(`  queue    pending operations ${pending}`)
  } else if (statsRes && !statsRes.ok) {
    lines.push(`  memories stats unavailable (${statsRes.status || 'unreachable'}${statsRes.error ? `: ${statsRes.error}` : ''})`)
  }
  if (pagesRes?.ok) {
    const total = pagesRes.pages.length
    const stale = pagesRes.pages.filter((page) => page.isStale).length
    lines.push(`  pages    ${total} page(s)${stale > 0 ? ` (${stale} stale)` : ''}`)
  } else if (pagesRes?.status === 404) {
    lines.push('  pages    bank not seeded yet (404)')
  } else if (pagesRes) {
    lines.push(`  pages    unavailable (${pagesRes.status || 'unreachable'}${pagesRes.error ? `: ${pagesRes.error}` : ''})`)
  }
  return lines.join('\n')
}

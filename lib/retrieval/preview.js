/**
 * Read-only preview of the hierarchy view for one question.
 *
 * The opt-in policies change what a turn injects, which is hard to judge from a
 * config diff. This asks the real lane for the payload with the hierarchy policy
 * forced and the journal muted, then compiles it — the same code a turn runs, so
 * nothing here can drift from it.
 *
 * Shared by `scripts/preview-hierarchy.mjs` and `/hindsight preview`. It writes
 * no profile and no journal row and changes no default; the caller decides
 * whether the resolved policy is the one a real turn would use and should say so.
 */
import { createMemoryLane, resolveRuntimeTarget, retrievalPolicyFor } from '../memory-lane.js'
import { GLOBAL_PREF_CLOSE, GLOBAL_PREF_OPEN, splitGlobalPreferenceBlock } from '../envelope.js'
import { withJournalMuted } from '../log.js'
import { estimateCalibratedTokens, estimateTokens } from '../tokens.js'
import { hierarchyView, planHierarchyRetrieval } from './hierarchy.js'

export const PREVIEW_VERSION = 'dsh-hindsight-tuner/hierarchy-preview@1'

/**
 * The ceiling a first turn actually gets.
 *
 * Under `budgetPolicy: adaptive` the first recall of a session takes the deep
 * tier (capped by `maxInjectTokens`); otherwise the cap is the ceiling.
 *
 * @param {object} settings
 * @param {number | null} flagBudget
 * @returns {{budget: number, source: string}}
 */
export function resolveBudget(settings = {}, flagBudget = null) {
  if (Number(flagBudget) > 0) return { budget: Math.trunc(Number(flagBudget)), source: '--budget' }
  const cap = Number(settings?.maxInjectTokens) > 0 ? Number(settings.maxInjectTokens) : 2400
  const deep = Number(settings?.budgetTiers?.deep) > 0 ? Number(settings.budgetTiers.deep) : null
  const adaptive = String(settings?.budgetPolicy ?? 'off').toLowerCase() === 'adaptive'
  if (adaptive && deep !== null) return { budget: Math.min(cap, Math.trunc(deep)), source: 'deep tier' }
  return { budget: Math.trunc(cap), source: 'maxInjectTokens, schema default or env' }
}

/**
 * Count what the payload carries, from the payload itself.
 *
 * @param {string | null} text
 * @returns {{pages: number, bullets: number, evidenceLines: number, unattached: number, deduped: number}}
 */
export function countPayload(text) {
  const body = typeof text === 'string' ? text : ''
  // The global-preference envelope is part of the payload but it is not a recall
  // bullet: counting its lines as recall would overstate what the project's bank
  // returned.
  let preferences = 0
  let bullets = 0
  let inPreferences = false
  for (const line of body.split('\n')) {
    if (line.startsWith(GLOBAL_PREF_OPEN)) {
      inPreferences = true
      continue
    }
    if (inPreferences && line.startsWith(GLOBAL_PREF_CLOSE)) {
      inPreferences = false
      continue
    }
    if (!/^- \[/.test(line)) continue
    if (inPreferences) preferences += 1
    else bullets += 1
  }
  return {
    pages: (body.match(/^## .*\(pageId: /gm) ?? []).length,
    bullets,
    preferences,
    evidenceLines: (body.match(/^证据：/gm) ?? []).length,
    unattached: body.includes('未挂接证据') ? 1 : 0,
    deduped: 0,
  }
}

/**
 * Read and compile one preview.
 *
 * @param {object} options
 * @param {string} options.query
 * @param {string} [options.cwd]
 * @param {number | null} [options.budget] an explicit ceiling; otherwise the profile's
 * @param {object} [options.settings] normalized plugin settings
 * @returns {Promise<object>}
 */
export async function buildPreview({ query, cwd = process.cwd(), budget = null, settings = {} } = {}) {
  const question = String(query ?? '').trim()
  const target = resolveRuntimeTarget(cwd)
  const laneSettings = {
    ...settings,
    retrievalPolicy: 'hierarchy',
    readOnly: true,
    autoSeed: false,
    retainSessions: false,
    manageBankConfig: false,
    allowMemoryRetain: false,
  }
  // Resolve the two numbers the way the lane does, or the report would describe a
  // plan the lane never ran: the shared profile's `recallOptions.max_tokens` and
  // `pageSearchLimit` win over the bundle row.
  const recallMaxTokens = Number(
    target.effective?.recallOptions?.max_tokens ?? laneSettings.recallMaxTokens ?? 2000,
  ) || 2000
  const pageLimit = Math.max(1, Math.min(25, Number(target.effective?.pageSearchLimit ?? 5) || 5))
  const plan = planHierarchyRetrieval({
    promptText: question,
    mode: target.effective?.autoInject ?? laneSettings.autoInject ?? 'pages',
    pageLimit,
    recallMaxTokens,
    readAhead: laneSettings.hierarchyReadAhead === true,
  })
  const resolved = resolveBudget(laneSettings, budget)
  // `retrievalPolicyFor` lets the shared profile win, so a pinned policy means the
  // lane did not run the hierarchy plan at all. Reporting the hierarchy channels
  // would describe a read that never happened.
  const policy = retrievalPolicyFor(target.effective, laneSettings)
  const sharedPolicy = typeof target.effective?.retrievalPolicy === 'string'
    ? target.effective.retrievalPolicy.trim().toLowerCase()
    : ''
  const profilePinned = ['legacy', 'adaptive', 'hierarchy'].includes(sharedPolicy)
  const policyForced = !profilePinned && policy === 'hierarchy'
  const lane = createMemoryLane(laneSettings)
  const text = await withJournalMuted(() => lane.fetchTurnRecall({ cwd, promptText: question }))
  const count = laneSettings.tokenBudgetMode === 'calibrated' ? estimateCalibratedTokens : estimateTokens
  // The governor reserves the global-preference block before it lets any view
  // touch the candidate: the preference block is split off, its tokens are
  // booked, and the compiler sees only the project's memory. A preview that
  // compiles the whole payload would show preferences competing with memory and
  // could report a tree the turn would never produce.
  const split = text ? splitGlobalPreferenceBlock(text) : null
  const preferenceText = split ? `${split.prefix}${split.body}` : ''
  const preferenceTokens = preferenceText ? count(preferenceText) : 0
  const memoryText = split ? split.tail.replace(/^\n+/, '') : (text ?? '')
  const hasMemory = memoryText.trim().length > 0
  const view = hasMemory
    ? hierarchyView({
        text: memoryText,
        contextText: question,
        grain: plan.grain,
        budget: Math.max(0, resolved.budget - preferenceTokens),
        count,
        evidenceFloorPct: laneSettings.hierarchyEvidenceFloorPct ?? 0,
        evidenceRank: laneSettings.hierarchyEvidenceRank ?? 'overlap',
        evidenceNegation: laneSettings.hierarchyEvidenceNegation === true,
        structureDetail: laneSettings.hierarchyStructureDetail === 'full' ? 'full' : 'slim',
        slimSummaryTokens: laneSettings.hierarchySummaryTokens ?? 40,
      })
    : null
  const counts = countPayload(memoryText)
  const prefCounts = preferenceText ? countPayload(preferenceText) : null
  return {
    version: PREVIEW_VERSION,
    bank: target.resolution.bank,
    query: question,
    policy,
    policyForced,
    grain: plan.grain,
    action: policy === 'hierarchy' ? plan.action : policy,
    channels: policy === 'hierarchy' ? plan.channels : [],
    recallBudget: policy === 'hierarchy' ? plan.recallBudget : 0,
    budget: resolved.budget,
    budgetSource: resolved.source,
    preferencesText: preferenceText,
    preferencesTokens: preferenceTokens,
    hasMemory,
    payload: text !== null,
    pages: counts.pages,
    bullets: counts.bullets,
    preferences: prefCounts ? prefCounts.preferences : counts.preferences,
    evidenceLines: counts.evidenceLines,
    unattached: counts.unattached,
    deduped: counts.deduped,
    view: view === null
      ? null
      : {
          text: view.text,
          tokens: view.tokens,
          kept: view.kept,
          blocks: view.blocks,
          hits: view.hits,
          evidence: view.evidence,
          reasons: view.reasons,
        },
  }
}

/**
 * Render the preview for a reader.
 *
 * @param {object} preview
 * @returns {string}
 */
export function formatPreview(preview) {
  const lines = []
  lines.push(`policy    ${preview.policy}${preview.policyForced === true ? ' (forced for this preview)' : ' (the shared profile pins it, so this is what a turn injects today)'}`)
  lines.push(
    preview.channels.length > 0
      ? `plan      grain ${preview.grain} · channels ${preview.channels.join(' then ')} · leaf recall ${preview.recallBudget} tokens`
        + ` · view ceiling ${preview.budget} (${preview.budgetSource})`
      : `plan      none: the lane read per "${preview.policy}", so the hierarchy plan did not run · view ceiling ${preview.budget} (${preview.budgetSource})`,
  )
  if (preview.payload === false) {
    lines.push('read      nothing: the lane returned no payload (autoInject none, a disabled lane, or an empty bank)')
    return lines.join('\n')
  }
  // After fusion a recall bullet becomes an evidence line, so a zero here is the
  // normal case under the hierarchy policy; omit counters that would read as
  // "nothing arrived" when something did.
  if (preview.preferencesTokens > 0) {
    lines.push(`prefs     reserved ${preview.preferencesTokens} token(s) before the tree (the governor's split)`)
  }
  if (!preview.hasMemory) {
    lines.push('read      only the preference block: the lane returned no project memory')
    return lines.join('\n')
  }
  const read = [`${preview.pages} page section(s)`]
  if (preview.bullets > 0) read.push(`${preview.bullets} recall bullet(s)`)
  if (preview.preferences > 0) read.push(`${preview.preferences} preference line(s)`)
  if (preview.evidenceLines > 0) read.push(`${preview.evidenceLines} evidence candidate(s)`)
  if (preview.unattached > 0) read.push(`${preview.unattached} section(s) of unattached evidence`)
  if (preview.deduped > 0) read.push(`${preview.deduped} bullet(s) already in the page`)
  lines.push(`read      ${read.join(' · ')}`)
  if (preview.view === null) {
    lines.push('view      declined (nothing shares a word with the question); the governor would truncate instead')
    return lines.join('\n')
  }
  lines.push('compiler  hierarchy (a turn compiles this only when viewPolicy resolves to hierarchy; otherwise the governor truncates)')
  const memoryBudget = Math.max(0, preview.budget - (preview.preferencesTokens ?? 0))
  lines.push(
    `view      ${preview.view.tokens} of ${memoryBudget} memory tokens · kept ${preview.view.kept} of ${preview.view.blocks} sections`
      + ` · hits ${preview.view.hits} · evidence ${preview.view.evidence.kept}`
      + (preview.view.evidence.dropped > 0 ? ` (${preview.view.evidence.dropped} did not fit)` : ''),
  )
  lines.push('')
  if (preview.preferencesText) {
    lines.push(preview.preferencesText)
    lines.push('')
  }
  lines.push(preview.view.text)
  return lines.join('\n')
}

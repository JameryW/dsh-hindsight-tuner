/**
 * Built-in standalone Hindsight lane and native agent tools.
 *
 * When `@vectorize-io/hindsight-coding-agents` is absent or disabled, this
 * module drives Hindsight directly via `lib/http-client.js` so `@jameryw/dsh-hindsight-tuner`
 * works as a self-contained single plugin:
 *   - `fetchTurnRecall()` pulls `pages`, `recall`, or `reflect` context on a
 *     turn when no external plugin already injected a memory message;
 *   - `registerHindsightTools()` exposes `hindsight_search_pages`,
 *     `hindsight_list_pages`, `hindsight_read_page`, `hindsight_recall`,
 *     `hindsight_reflect`, and `hindsight_retain`.
 */

import { getPath, readConfigFile, readSyncState, writeBankSyncState } from './config-file.js'
import {
  bootstrapCodingBank,
  buildCodebaseSurvey,
  captureInitiative,
  documentIdForTitle,
  ensureBank,
  ensureDaemonAwake,
  fetchSyncStatus,
  listPages,
  pageTriggerFromConfig,
  readPage,
  recallMemories,
  reflectMemories,
  retainMemories,
  searchPages,
  seedBankFromGit,
  surveyCodebase,
  syncBankConfig,
  syncPageTriggers,
} from './http-client.js'
import {
  bankResolution,
  effectiveConfig,
  effectiveServer,
  optedOut,
  projectName,
} from './diagnostics.js'
import {
  DEFAULT_OLDER_THAN_DAYS,
  FACT_SEED_TAGS,
  FACT_STATUSES,
  MAX_PRUNE_LIMIT,
  MAX_SEED_FACTS,
  PRUNE_TERMINAL_STATUSES,
  formatFactPruneReport,
  createFactRegistry,
  createFileFactStore,
  evaluateValidity,
  factStorePath,
  formatFactRegistryStats,
  readSeedState,
  reconcileFactSeeds,
  seedReconcileSummary,
  seedStatePath,
  seedSummary,
  seedVerifiedFacts,
  summarizeFactRegistry,
  summarizeSeedOrphans,
  summarizeSeedStateForBank,
  resolveScopeContext,
  scopeFromContext,
} from './facts/index.js'
// v0.32/v0.33/v0.34 exact fact-scope helpers; imported from the module
// directly because the facts barrel is outside this task's write scope.
import { matchesFactScope, summarizeSeedScopes } from './facts/seed.js'
import { GLOBAL_PREF_CLOSE, GLOBAL_PREF_OPEN, escapeEnvelopeBoundaries, stripRuntimePrefixes } from './envelope.js'
import { resolveGitBranchFs, resolveGitHeadFs } from './git-fs.js'
import { record } from './log.js'
import { annotateParentContext, composeHierarchySections, expandPageHits, fuseHierarchyChannels, indexPageTree, planHierarchyRetrieval, planRelatedReads, retainExpandedPages } from './retrieval/hierarchy.js'
import { HYBRID_RECALL_MIN_REMAINING_MS, routeRetrieval } from './retrieval/router.js'
import { createRetentionRuntime } from './retention/index.js'
import { createDeadline } from './runtime/deadline.js'
import { estimateTokens } from './tokens.js'
import { coverageGaps, createDefaultValidatorRegistry } from './validators/index.js'
import { isConversationSourceKind } from './view.js'

function textOutput(renderFn) {
  return {
    schema: { type: 'string' },
    render: renderFn ?? ((_args, value) => [{ type: 'text', text: value }]),
  }
}

// ---------------------------------------------------------------------------
// Evidence-checked fact registry (v0.25, advisory)
// ---------------------------------------------------------------------------

/** Exact fact-scope fields accepted by seed/list/get filters (v0.33/v0.34). */
const FACT_SEED_SCOPE_KEYS = Object.freeze(['tenantId', 'projectId', 'branch', 'taskId'])

/**
 * Parse and strictly validate an exact fact-scope filter argument.
 *
 * Shared by seed/reconcile (v0.33) and list/get (v0.34). A filter is a plain
 * object with any of `tenantId`/`projectId`/`branch`/`taskId`; values are
 * trimmed, `undefined`/`null`/empty values are ignored, and an empty filter
 * means "no filter". Unknown fields and non-string values are rejected with
 * actionable text instead of silently widening a query: a typo like
 * `{project: 'p'}` must never return every fact.
 *
 * @param {unknown} rawScope value of `args.scope`
 * @param {string} context tool/action label used in the error text
 * @returns {{ok: true, scope: object|null}|{ok: false, error: string}}
 */
function parseFactScopeArgument(rawScope, context) {
  if (rawScope === undefined || rawScope === null) return { ok: true, scope: null }
  if (typeof rawScope !== 'object' || Array.isArray(rawScope)) {
    return { ok: false, error: `${context}: scope must be an object with tenantId/projectId/branch/taskId.` }
  }
  const cleaned = {}
  for (const key of Object.keys(rawScope)) {
    if (!FACT_SEED_SCOPE_KEYS.includes(key)) {
      return {
        ok: false,
        error: `${context}: scope has unknown field ${JSON.stringify(key)}; use ${FACT_SEED_SCOPE_KEYS.join('/')}.`,
      }
    }
    const raw = rawScope[key]
    if (raw === undefined || raw === null) continue
    if (typeof raw !== 'string') {
      return { ok: false, error: `${context}: scope.${key} must be a string.` }
    }
    const value = raw.trim()
    if (value) cleaned[key] = value
  }
  return { ok: true, scope: Object.keys(cleaned).length > 0 ? cleaned : null }
}

/**
 * Render a validated scope filter for read-only tool output.
 *
 * Values are user-controlled strings, so they are control-character scrubbed and
 * clipped before appearing in a transcript; field order is sorted for
 * deterministic output. No fact claims or evidence are involved.
 *
 * @param {object|null} scope
 * @returns {string}
 */
function formatFactScopeFilter(scope) {
  if (!scope || typeof scope !== 'object') return ''
  return Object.keys(scope)
    .sort()
    .map((key) => {
      const raw = typeof scope[key] === 'string' ? scope[key] : ''
      const clean = raw
        .replace(/[\u0000-\u001f\u007f-\u009f]/gu, '?')
        .replace(/\s+/gu, ' ')
        .trim()
      const clipped = clean.length > 80 ? `${clean.slice(0, 80)}…` : clean
      return `${key}=${clipped}`
    })
    .join(' · ')
}

/** One-line fact summary for `hindsight_fact`/`/hindsight facts`. */
function factLine(fact, { withClaim = false } = {}) {
  const evidence = Array.isArray(fact.evidenceRefs) ? fact.evidenceRefs.length : 0
  const claim = withClaim && typeof fact.claim === 'string'
    ? ` · ${fact.claim.length > 140 ? `${fact.claim.slice(0, 140)}…` : fact.claim}`
    : ''
  return `- ${fact.factId} [${fact.type}/${fact.status}] rev ${fact.revision} · ${evidence} evidence ref(s)` +
    (fact.verificationMethod ? ` · ${fact.verificationMethod}` : '') + claim
}

/** Human output for a promote() decision (candidate -> verified/quarantined/unverified). */
function formatFactPromotion(result) {
  const lines = [
    `${result.factId}: ${result.status}${result.applied ? ' (updated)' : ' (unchanged)'}` +
      ` · coverage ${result.coverage?.passed ?? 0}/${result.coverage?.total ?? 0}`,
  ]
  if (Array.isArray(result.reasons) && result.reasons.length > 0) {
    lines.push(...result.reasons.slice(0, 8).map((reason) => `  reason: ${reason}`))
  }
  const required = Array.isArray(result.requiredEvidence) && result.requiredEvidence.length > 0
    ? result.requiredEvidence.join(', ')
    : 'none'
  lines.push(`  evidence required for ${result.fact?.type ?? 'this type'}: ${required}`)
  if (result.fact?.verificationMethod) lines.push(`  method: ${result.fact.verificationMethod}`)
  return lines.join('\n')
}

/** Human output for an invalidation pass (read-only preview + applied rows). */
function formatFactValidity(report, applied) {
  const counts = report?.counts ?? {}
  const lines = [
    `validity: ${counts.total ?? 0} fact(s) · valid ${counts.valid ?? 0}` +
      ` · invalidated ${counts.invalidated ?? 0} · expired ${counts.expired ?? 0}` +
      ` · unknown ${counts.unknown ?? 0}` +
      (report?.gitAvailable === false ? ' · git unavailable (version checks unknown)' : ''),
  ]
  const invalidated = (report?.results ?? []).filter((row) => row.status === 'invalidated' || row.status === 'expired')
  for (const row of invalidated.slice(0, 12)) {
    lines.push(`  ${row.factId}: ${row.status}${row.reasons?.[0] ? ` — ${row.reasons[0]}` : ''}`)
  }
  if (invalidated.length > 12) lines.push(`  … and ${invalidated.length - 12} more`)
  if (applied) {
    lines.push(
      `applied: ${applied.applied?.length ?? 0} invalidated · ${applied.unchanged?.length ?? 0} unchanged` +
        ` · ${applied.skipped?.length ?? 0} skipped (revision changed)`,
    )
  }
  return lines.join('\n')
}

/** Current HEAD SHA for validity checks; null when the cwd is not a git checkout. */
function factHeadSha(cwd) {
  try {
    return resolveGitHeadFs(cwd) || null
  } catch {
    return null
  }
}

/** Resolve the effective server, bank, and config layers for `cwd`. */
export function resolveRuntimeTarget(cwd = process.cwd()) {
  const safeCwd = cwd || process.cwd()
  const file = readConfigFile()
  const project = projectName(safeCwd)
  const baseLayers = effectiveConfig(file.config, { cwd: safeCwd })
  const resolution = bankResolution(baseLayers.config, project.name, safeCwd)
  const bankKey = resolution.base ?? resolution.bank
  const bankSection = bankKey ? baseLayers.config?.banks?.[bankKey] : null
  const layers = bankSection && typeof bankSection === 'object' && !Array.isArray(bankSection)
    ? effectiveConfig(file.config, { cwd: safeCwd, bank: bankKey })
    : baseLayers
  const effective = layers.config
  const isOptedOut = optedOut(effective, safeCwd)
  const resolvedServer = effectiveServer(effective, {}, { tokenSource: layers.tokenSource })
  const disabled = resolvedServer.disabled || isOptedOut
  return {
    cwd: safeCwd,
    file,
    project,
    resolution,
    layers,
    effective,
    isOptedOut,
    server: { ...resolvedServer, disabled },
  }
}

/**
 * Deadlines for the two long-running reads.
 *
 * Recall and reflect are far heavier than a page lookup: on a local daemon the
 * retrieval fan-out can take 20s and an agentic reflection can take well over a
 * minute. A turn-time injection must still fail fast (it blocks the user), but an
 * explicit tool call may wait — so the two paths resolve their deadline
 * separately instead of sharing `injectTimeoutMs`.
 */
export const DEFAULT_INJECT_TIMEOUT_MS = 7000
export const DEFAULT_RECALL_TOOL_TIMEOUT_MS = 60000
export const DEFAULT_REFLECT_INJECT_TIMEOUT_MS = 15000
// Reflection is an agentic synthesis end to end: measured 83 s and 143 s for the
// same query on a local daemon, so a minute-scale default would report a healthy
// reflection as a timeout.
export const DEFAULT_REFLECT_TOOL_TIMEOUT_MS = 300000

function positiveInteger(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

/**
 * Turn-time recall keeps the injection deadline; `recallTimeoutMs` overrides it.
 * A tool call falls back to `recallToolTimeoutMs`, then to a floor that a slow
 * bank still fits inside.
 */
export function recallDeadline(effective = {}, settings = {}, { tool = false } = {}) {
  const inject = positiveInteger(effective.injectTimeoutMs ?? settings.injectTimeoutMs) || DEFAULT_INJECT_TIMEOUT_MS
  const recall = positiveInteger(effective.recallTimeoutMs) || inject
  if (!tool) return recall
  return positiveInteger(effective.recallToolTimeoutMs)
    || positiveInteger(effective.recallTimeoutMs)
    || Math.max(recall, DEFAULT_RECALL_TOOL_TIMEOUT_MS)
}

/** Tool-side reflection: the caller asked for it, so it gets a synthesis deadline. */
export function reflectToolDeadline(effective = {}) {
  return positiveInteger(effective.reflectToolTimeoutMs)
    || positiveInteger(effective.reflectTimeoutMs)
    || DEFAULT_REFLECT_TOOL_TIMEOUT_MS
}

// ---------------------------------------------------------------------------
// v0.24 bounded adaptive retrieval: policy resolution and budget selection.
// ---------------------------------------------------------------------------

/**
 * A turn-time read only bothers waking the local daemon when enough budget is
 * left to make the wake meaningful. Waking is best-effort: a turn that already
 * spent most of its deadline must fail fast, not start a 3 s side quest.
 */
const WAKE_MIN_REMAINING_MS = 300

const RETRIEVAL_POLICY_VALUES = ['legacy', 'adaptive', 'hierarchy']

/**
 * Resolve the retrieval policy layer by layer.
 *
 * Precedence matches `autoInject`: the shared profile wins when it names a valid
 * policy (one user can pin a workspace without editing the bundle), and the
 * bundle row/env override applies otherwise. An invalid value falls back to
 * `legacy` here; `validateConfig`/`validateSettings` report it separately rather
 * than letting a typo silently enable a model-visible change.
 */
export function retrievalPolicyFor(effective = {}, settings = {}) {
  const shared = typeof effective?.retrievalPolicy === 'string' ? effective.retrievalPolicy.trim().toLowerCase() : ''
  if (RETRIEVAL_POLICY_VALUES.includes(shared)) return shared
  const configured = typeof settings?.retrievalPolicy === 'string' ? settings.retrievalPolicy.trim().toLowerCase() : ''
  return RETRIEVAL_POLICY_VALUES.includes(configured) ? configured : 'legacy'
}

/**
 * Whether the turn-time reads share one absolute deadline.
 *
 * Defaults to on: it can only *clip* the existing per-mode ceilings (a read can
 * never take longer than before), so it does not change what a well-behaved
 * bank returns. An explicit `false` in either the bundle row/env or the shared
 * profile restores the exact pre-0.24 per-request timeouts.
 */
export function unifiedDeadlineFor(effective = {}, settings = {}) {
  if (settings?.unifiedDeadline === false) return false
  if (effective?.unifiedDeadline === false) return false
  return true
}

/**
 * The one absolute budget for this read, using the same ceilings the lane used
 * per request before: pages -> `injectTimeoutMs`, recall -> `recallDeadline`,
 * reflect -> `reflectTimeoutMs`.
 */
function turnRetrievalBudget(mode, effective = {}, settings = {}) {
  const inject = positiveInteger(effective.injectTimeoutMs ?? settings?.injectTimeoutMs) || DEFAULT_INJECT_TIMEOUT_MS
  if (mode === 'recall') return recallDeadline(effective, settings)
  if (mode === 'reflect') return positiveInteger(effective.reflectTimeoutMs ?? inject) || inject
  return inject
}

/**
 * Should a hybrid (pages-first) read still start its recall fallback? Without a
 * unified deadline the fallback keeps its own configured timeout, so it is
 * always allowed; with one, starting a recall with less than the router's floor
 * left would only guarantee a deadline failure.
 */
function hybridFallbackAllowed(deadline) {
  if (!deadline) return true
  return deadline.remaining() >= HYBRID_RECALL_MIN_REMAINING_MS
}

const MAX_RETAINED_SESSIONS = 64
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]{4,})(@)/gi
const AUTH_HEADER_SECRET = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const KNOWN_API_KEYS = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|hsk_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})\b/g
const KEY_VALUE_PRECHECK = /(?:token|secret|passw(?:or)?d|key)["']?\s*[:=]/i
const KEY_VALUE_SECRET = /(["']?(?:[A-Za-z0-9_]*_(?:token|secret|password|passwd|api_?key|private_?key)|apiToken|api_token|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|clientSecret|client_secret|authToken|auth_token|privateKey|private_key|password|passwd|secret)["']?\s*[:=]\s*["']?)(?![0-9]+\b)([^"'\s,}\n]{8,})/gi

/** Scrub common bearer/basic credentials, URL passwords, PEM private keys, and API keys before retention. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  let out = text
  if (out.includes('PRIVATE KEY-----')) out = out.replace(PEM_PRIVATE_KEY, '[REDACTED_PRIVATE_KEY]')
  if (out.includes('://') && out.includes('@')) out = out.replace(URL_CREDENTIALS, '$1[REDACTED]$3')
  out = out
    .replace(AUTH_HEADER_SECRET, '$1[REDACTED]')
    .replace(KNOWN_API_KEYS, '[REDACTED_KEY]')
  if ((out.includes(':') || out.includes('=')) && KEY_VALUE_PRECHECK.test(out)) {
    out = out.replace(KEY_VALUE_SECRET, '$1[REDACTED]')
  }
  return out
}

function rememberSession(map, key, value) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > MAX_RETAINED_SESSIONS) map.delete(map.keys().next().value)
}

const SESSION_RETAIN_CONTEXT =
  'conversation between the user and you (the coding agent): user turns are the user\'s words and decisions, assistant turns are yours. When an assistant turn says something is fixed, passes or works, record it as the agent\'s claim ("the agent reported X fixed"), not as an established fact.'

const INJECTED_TAG_BLOCKS = /<hindsight_(?:pages|page_refresh|memories|context)>[\s\S]*?<\/hindsight_(?:pages|page_refresh|memories|context)>/gi

function stripInjectedBlocks(text) {
  return stripRuntimePrefixes(String(text ?? '')).replace(INJECTED_TAG_BLOCKS, '').trim()
}

export function liveTokenProvider(cwd) {
  return () => resolveRuntimeTarget(cwd).server.token
}

/**
 * Auto-wake the standalone local daemon when `serverMode === 'daemon'` and
 * `status === 0`.
 *
 * An optional absolute `deadline` (v0.24) clips the wake: a turn-time read that
 * is nearly out of budget skips the wake instead of spending its remaining
 * milliseconds waiting for a daemon that may still be loading models. Tool and
 * command callers pass no deadline and keep the historical wait.
 */
export async function wakeTargetDaemon(res, target, timeoutMs = 4000, { deadline = null, signal = null } = {}) {
  if (res?.status !== 0 || target?.server?.mode !== 'daemon') return false
  if (deadline && (deadline.expired() || deadline.remaining() < WAKE_MIN_REMAINING_MS)) return false
  const woken = await ensureDaemonAwake({
    apiUrl: target.server.apiUrl,
    apiToken: target.server.token,
    apiPort: target.effective?.apiPort ?? 9077,
    daemonIdleTimeout: target.effective?.daemonIdleTimeout,
    daemonProfile: target.effective?.daemonProfile,
    embedPackagePath: target.effective?.embedPackagePath ?? process.env.HINDSIGHT_EMBED_PACKAGE_PATH,
    embedVersion: target.effective?.embedVersion ?? process.env.HINDSIGHT_EMBED_VERSION,
    waitMs: Math.min(3000, Math.max(400, Math.floor((timeoutMs || 4000) * 0.6))),
    deadline,
    signal,
  })
  if (woken.ok && woken.spawned) {
    record({ event: 'daemon_started', harness: 'dsh', apiUrl: target.server.apiUrl })
  }
  return woken.ok
}

function readSessionEvents(session) {
  try {
    const raw = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events
    if (!Array.isArray(raw)) return []
    const inherited = Number.isInteger(session?.inheritedEventCount) && session.inheritedEventCount > 0
      ? session.inheritedEventCount
      : 0
    return inherited > 0 ? raw.slice(inherited) : raw
  } catch {
    return []
  }
}

function extractContentBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function extractEventText(event) {
  if (event?.type === 'tool/call') {
    const name = event?.data?.name
    if (typeof name === 'string' && name.trim()) return `[tool: ${name.trim()}]`
    return ''
  }
  // Real DSH stores `assistant/message` payload at `event.data.message.content`,
  // while `user/message` and synthetic test events use `event.data.content`.
  const content = event?.data?.message?.content ?? event?.data?.content ?? event?.content
  return stripInjectedBlocks(extractContentBlocks(content))
}

export function classifyEventRole(event, sourceKind) {
  if (!event || typeof event !== 'object') return null
  const type = typeof event.type === 'string' ? event.type : ''
  const role = event?.data?.message?.role ?? event?.data?.role ?? event?.role ?? ''
  if (type === 'user/message' || (!type && role === 'user')) {
    const kind = event?.data?.source?.kind ?? event?.source?.kind ?? ''
    // Only a human user turn belongs under `User:` in a retained memory.
    // Harness-authored context (skill catalog, runtime/time reminders, goal or
    // job notices) and other plugin injections are not the user's words; they
    // used to flood the retained text and dilute the real prompt.
    if (!isConversationSourceKind(kind, sourceKind)) return null
    return 'user'
  }
  if (type === 'assistant/message' || role === 'assistant') return 'assistant'
  if (type === 'tool/call' && typeof event?.data?.name === 'string') return 'action'
  return null
}

export function extractCompletedExchanges(events, watermark, sourceKind) {
  let lastAssistantIndex = -1
  let lastAssistantSeq = watermark
  const annotated = []

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    const seq = Number.isFinite(event?.seq) && event.seq > 0 ? event.seq : index + 1
    if (seq <= watermark) continue
    const role = classifyEventRole(event, sourceKind)
    if (!role) continue
    const text = extractEventText(event).trim()
    if (!text) continue
    const ts = typeof event.time === 'number' && Number.isFinite(event.time)
      ? new Date(event.time).toISOString()
      : null
    const pos = annotated.length
    annotated.push({ seq, role, text, ts })
    if (role === 'assistant') {
      lastAssistantIndex = pos
      lastAssistantSeq = seq
    }
  }

  if (lastAssistantIndex < 0) return { exchanges: [], nextWatermark: watermark }

  const exchanges = []
  let userParts = []
  let actionParts = []
  let assistantParts = []
  let startSeq = null
  let endSeq = null
  let timestamp = null

  const flush = () => {
    if (assistantParts.length === 0) return
    const userText = userParts.join('\n').trim()
    const assistantText = assistantParts.join('\n').trim()
    const actionsText = [...new Set(actionParts)].slice(0, 12).join(', ')
    if (assistantText.length > 0 && userText.length + assistantText.length >= 20) {
      exchanges.push({ startSeq, endSeq, userText, actionsText, assistantText, timestamp })
    }
    userParts = []
    actionParts = []
    assistantParts = []
    startSeq = null
    endSeq = null
    timestamp = null
  }

  for (let i = 0; i <= lastAssistantIndex; i += 1) {
    const entry = annotated[i]
    if (entry.role === 'user') {
      if (assistantParts.length > 0) flush()
      if (startSeq === null) startSeq = entry.seq
      if (!timestamp && entry.ts) timestamp = entry.ts
      endSeq = entry.seq
      userParts.push(entry.text)
    } else if (entry.role === 'action') {
      if (startSeq === null) startSeq = entry.seq
      endSeq = entry.seq
      actionParts.push(entry.text)
    } else {
      if (startSeq === null) startSeq = entry.seq
      if (!timestamp && entry.ts) timestamp = entry.ts
      endSeq = entry.seq
      assistantParts.push(entry.text)
    }
  }
  flush()

  return { exchanges, nextWatermark: lastAssistantSeq }
}

function retainAllowed(target) {
  if (target.server.disabled) return false
  if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false') return false
  if (target.effective.retainSessions === false) return false
  return true
}

export function resolveRetainTags(target, settings, extraTags = []) {
  const tags = new Set()
  if (Array.isArray(target.effective.retainTags)) {
    for (const tag of target.effective.retainTags) if (typeof tag === 'string' && tag.trim()) tags.add(tag.trim())
  }
  if (Array.isArray(extraTags)) {
    for (const tag of extraTags) if (typeof tag === 'string' && tag.trim()) tags.add(tag.trim())
  }
  const scopes = target.effective.observationScopes ?? settings.observationScopes
  if (scopes === 'per_source') tags.add('source:dsh')
  return [...tags]
}

/**
 * Compose hydrated page bodies into injection sections.
 *
 * The first page is always kept: a turn that found one page should still get it
 * even when that page alone is bigger than the guard. Later pages are appended
 * while they fit, so one oversized page cannot silently crowd out the page that
 * actually answers the turn — the reads already happened, and the governor's
 * budgeted view (or its truncation fallback) does the real budget cut.
 */
/**
 * Character ceiling for a composed page payload.
 *
 * Nearly a sanity bound: a bank's pages are uneven, and on this machine one
 * 18k-char page used to consume the whole budget before any other page was
 * considered. Exported so the read-only preview and the lane cannot drift.
 *
 * @param {number} recallMaxTokens
 * @returns {number}
 */
export function pagePayloadCeiling(recallMaxTokens) {
  const budget = Number.isFinite(Number(recallMaxTokens)) && Number(recallMaxTokens) > 0 ? Number(recallMaxTokens) : 2000
  return Math.min(200_000, Math.max(40_000, budget * 32))
}

export function composePageSections(items, charCeiling) {
  const sections = []
  let chars = 0
  for (const item of items) {
    if (!item) continue
    const section = `## ${item.title} (pageId: ${item.id})\n\n${item.body}`
    if (sections.length > 0 && chars + section.length > charCeiling) break
    sections.push(section)
    chars += section.length + 2
  }
  return sections
}

/**
 * Same ceiling as `composePageSections`, plus the page path. Used only by the
 * hierarchy retrieval policy so a hit can name its place in the tree. The
 * legacy composer is left unchanged.
 *
 * @param {Array<{id?: string, title?: string, path?: string, body?: string} | null>} items
 * @param {number} charCeiling
 * @returns {string[]}
 */
export function composeHierarchyPageSections(items, charCeiling) {
  return composeHierarchySections(items, charCeiling)
}

const GIT_SYNC_COOLDOWN_MS = 60_000

/**
 * Collapse duplicated global preferences before they are injected.
 *
 * Consolidation can keep the same preference twice — once as a `world` fact and
 * once as an `observation` — and the global bank is small enough that those
 * near-duplicates crowd out distinct preferences in a tightly budgeted block.
 * Character-bigram containment catches reworded copies without merging facts
 * that merely share a word.
 */
function preferenceNormalized(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function preferenceBigrams(text) {
  const set = new Set()
  for (let index = 0; index < text.length - 1; index += 1) set.add(text.slice(index, index + 2))
  return set
}

function dedupeGlobalPreferences(results, limit = 8) {
  const kept = []
  const keptBigrams = []
  for (const item of Array.isArray(results) ? results : []) {
    const text = typeof item?.text === 'string' ? item.text.trim() : ''
    if (!text) continue
    const normalized = preferenceNormalized(text)
    if (!normalized) continue
    const grams = preferenceBigrams(normalized)
    const duplicate = keptBigrams.some((previous) => {
      if (!grams.size || !previous.size) return false
      let overlap = 0
      for (const gram of grams) if (previous.has(gram)) overlap += 1
      return overlap / Math.min(grams.size, previous.size) >= 0.8
    })
    if (duplicate) continue
    kept.push({ ...item, text })
    keptBigrams.push(grams)
    if (kept.length >= limit) break
  }
  return kept
}

function isGitIngestEnabled(value) {
  if (value === true) return true
  if (typeof value === 'string') return ['1', 'true', 'yes', 'on', 'auto', 'commits'].includes(value.trim().toLowerCase())
  return false
}

/**
 * Create the per-plugin built-in recall & retention engine used when no external
 * Hindsight plugin already owns the turn.
 */
export function createMemoryLane(settings) {
  const seededBanks = new Set()
  const syncedConfigBanks = new Set()
  const gitSyncCooldowns = new Map()
  const retainedSessions = new Map()
  const pendingPromises = new Set()
  const retainQueue = []
  let activeRetains = 0
  let retention = null

  function scheduleRetainTask(maxParallel, task) {
    const limit = Math.max(1, Math.min(16, Number.isInteger(maxParallel) ? maxParallel : 2))
    let resolveDone
    const done = new Promise((resolve) => { resolveDone = resolve })
    pendingPromises.add(done)

    const pump = () => {
      while (activeRetains < limit && retainQueue.length > 0) {
        const next = retainQueue.shift()
        activeRetains += 1
        Promise.resolve()
          .then(next.task)
          .catch(() => {})
          .finally(() => {
            activeRetains -= 1
            pendingPromises.delete(next.done)
            next.resolveDone()
            pump()
          })
      }
    }

    retainQueue.push({ task, done, resolveDone })
    pump()
    return done
  }

  /**
   * The durable-retain runtime, created on first use.
   *
   * A per-plugin singleton matters twice: it owns the per-bank pumps (one queue
   * per bank, not one per turn), and the crash-recovery scan must run once per
   * process. Creation itself does no I/O; the scan starts on `start()`.
   */
  function retentionRuntime() {
    if (retention === null) {
      retention = createRetentionRuntime(settings, {
        resolveAuth(operation) {
          let target = null
          try {
            target = resolveRuntimeTarget(operation.cwd)
          } catch {
            target = null
          }
          return {
            apiUrl: target?.server?.apiUrl || operation.apiUrl,
            apiToken: target?.server?.token,
            tokenProvider: target ? liveTokenProvider(operation.cwd) : undefined,
            disabled: !target || target.server.disabled || settings.allowMemoryRetain === false || !retainAllowed(target),
            reason: !target
              ? 'the workspace could not be resolved'
              : target.server.disabled
                ? formatDisabledReason(target)
                : 'session retention is disabled for this workspace',
          }
        },
      })
    }
    return retention
  }

  /** Whether session retains should take the durable outbox path for `target`. */
  function outboxEnabled(target = null) {
    if (settings.retainOutbox === false) return false
    if (target?.effective?.retainOutbox === false) return false
    return true
  }

  /**
   * Seed one session's in-memory retain state from the persisted watermarks.
   *
   * The turn hook re-reads the session snapshot on every call, so after a restart
   * it would replay every old exchange unless the capture watermark is restored.
   * A hydration failure degrades to the old from-zero behaviour: duplicate
   * document ids still collapse onto the same operation file through the outbox.
   */
  function restoreRetainState(sessionId, cwd) {
    const state = { watermark: 0, turns: 0 }
    if (outboxEnabled()) {
      try {
        const target = resolveRuntimeTarget(cwd)
        if (retainAllowed(target) && outboxEnabled(target)) {
          const persisted = retentionRuntime().restoreSession(target, sessionId)
          if (persisted) {
            state.watermark = Number.isInteger(persisted.captureWatermark) ? persisted.captureWatermark : 0
            state.turns = Number.isInteger(persisted.turns) ? persisted.turns : 0
          }
        }
      } catch {
        // Hydration only saves work; the durable operation files are the contract.
      }
    }
    rememberSession(retainedSessions, sessionId, state)
    return state
  }

  /**
   * Flush both retain paths with a bounded deadline.
   *
   * The legacy queue is bounded because a daemon that stopped answering must not
   * hang `/hindsight consolidate`; the dispatcher only waits for work that is due
   * now (a future retry is already durable and runs on the next process). Never
   * rejects: callers are command handlers and dispose paths.
   */
  async function flushRetains(options = {}) {
    const timeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15_000
    const deadline = Date.now() + timeoutMs
    const drainLegacy = async () => {
      while (pendingPromises.size > 0 && Date.now() < deadline) {
        await Promise.allSettled([...pendingPromises])
      }
    }
    const drainOutbox = () => {
      if (settings.retainOutbox === false) return Promise.resolve(true)
      try {
        return retentionRuntime().flush({ timeoutMs })
      } catch {
        return Promise.resolve(false)
      }
    }
    await Promise.allSettled([drainLegacy(), drainOutbox()])
  }

  /**
   * Kick the durable recovery scan (operations queued by an earlier process).
   * Called on session lifecycle and before the first durable retain; idempotent.
   */
  function startRetentionRecovery() {
    if (settings.retainOutbox === false || settings.allowMemoryRetain === false) return Promise.resolve(null)
    if (process.env.HINDSIGHT_RETAIN_SESSIONS === 'false') return Promise.resolve(null)
    try {
      return retentionRuntime().start()
    } catch {
      return Promise.resolve(null)
    }
  }

  /** Stop dispatcher timers on plugin dispose; queued files stay for the next run. */
  function stopRetention() {
    if (retention !== null) retention.stop()
  }

  /**
   * Read-only outbox counters for status/diagnostics (no dispatch, no timers).
   * Returns `null` when the durable path is disabled so a caller can omit the
   * section instead of printing zeros. Durable rows are read from disk, so the
   * numbers include operations queued by a previous process.
   */
  function retentionStats() {
    if (settings.retainOutbox === false) return null
    try {
      return retentionRuntime().stats()
    } catch {
      return null
    }
  }

  /**
   * Bank config for bootstrap/sync: the shared file wins, the bundle row is the
   * fallback. The page-trigger knobs live in the row because keeping pages fresh
   * is a deployment choice (they cost one synthesis each), not a global server
   * setting every harness should inherit.
   */
  function bankConfigFor(target) {
    return {
      ...target.effective,
      pageTriggerType: target.effective.pageTriggerType ?? settings.pageTriggerType,
      pageTriggerCron: target.effective.pageTriggerCron ?? settings.pageTriggerCron,
    }
  }

  function maybeAutoSeed(target) {
    if (settings.readOnly === true || settings.allowMemoryRetain === false || !retainAllowed(target)) return
    const enabled = target.effective.autoSeed === true || settings.autoSeed === true
    if (!enabled) return
    const bankId = target.resolution.bank
    if (seededBanks.has(bankId)) return
    seededBanks.add(bankId)
    const limit = Number.isFinite(target.effective.seedLimit) ? target.effective.seedLimit : 30
    const scopes = target.effective.observationScopes ?? settings.observationScopes
    const refreshToken = liveTokenProvider(target.cwd)
    Promise.resolve()
      .then(async () => {
        if (target.effective.manageBankConfig !== false) {
          await bootstrapCodingBank({
            apiUrl: target.server.apiUrl,
            apiToken: target.server.token,
            tokenProvider: refreshToken,
            bankId,
            project: target.project.name,
            config: { ...bankConfigFor(target), observationScopes: scopes },
          })
        }
        const prevSha = readSyncState().banks[bankId]?.lastGitSha ?? null
        const res = await seedBankFromGit({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: refreshToken,
          bankId,
          cwd: target.cwd,
          limit,
          sinceSha: prevSha,
          tags: resolveRetainTags(target, settings, ['source:git']),
          observationScopes: scopes,
        })
        if (res.ok && res.headSha) writeBankSyncState(bankId, { lastGitSha: res.headSha })
    if (res.ok && res.count > 0) record({ event: 'builtin_seed_ok', bank: bankId, count: res.count, endpoint: target.server.apiUrl })
        if (target.effective.codebaseSurvey === true) {
          const surveyRes = await surveyCodebase({
            apiUrl: target.server.apiUrl,
            apiToken: target.server.token,
            tokenProvider: refreshToken,
            bankId,
            cwd: target.cwd,
            tags: resolveRetainTags(target, settings, ['source:survey', 'source:upload', 'harness:dsh']),
            observationScopes: scopes,
            redactFn: redactSecrets,
          })
          if (surveyRes.ok) {
            writeBankSyncState(bankId, { lastSurveyAt: new Date().toISOString(), commitsSinceSurvey: 0 })
        record({ event: 'builtin_survey_ok', bank: bankId, files: surveyRes.fileCount, endpoint: target.server.apiUrl })
          }
        }
      })
      .catch(() => {
        // Cold-start seeding is strictly best-effort and must never disturb a turn.
      })
  }

  function maybeSyncGitCommits(target) {
    if (settings.readOnly === true || !retainAllowed(target) || settings.allowMemoryRetain === false) return
    const bankId = target.resolution.bank
    const syncState = readSyncState()
    const prevSha = syncState.banks[bankId]?.lastGitSha ?? null
    const enabled = isGitIngestEnabled(target.effective.gitIngest)
      || ((target.effective.autoSeed === true || settings.autoSeed === true) && Boolean(prevSha))
    if (!enabled) return

    const now = Date.now()
    const lastCheck = gitSyncCooldowns.get(bankId) ?? 0
    if (now - lastCheck < GIT_SYNC_COOLDOWN_MS) return
    gitSyncCooldowns.set(bankId, now)

    const limit = Number.isFinite(target.effective.seedLimit) ? target.effective.seedLimit : 30
    seedBankFromGit({
      apiUrl: target.server.apiUrl,
      apiToken: target.server.token,
      tokenProvider: liveTokenProvider(target.cwd),
      bankId,
      cwd: target.cwd,
      limit,
      sinceSha: prevSha,
      tags: resolveRetainTags(target, settings, ['source:git']),
      observationScopes: target.effective.observationScopes ?? settings.observationScopes,
    })
      .then(async (res) => {
        if (res.ok && res.headSha) writeBankSyncState(bankId, { lastGitSha: res.headSha })
        if (res.ok && res.count > 0) {
        record({ event: 'builtin_seed_ok', bank: bankId, count: res.count, incremental: true, endpoint: target.server.apiUrl })
          if (target.effective.codebaseSurvey === true) {
            const nextCommits = (syncState.banks[bankId]?.commitsSinceSurvey ?? 0) + res.count
            const refreshEvery = Number.isInteger(target.effective.surveyRefreshCommits) && target.effective.surveyRefreshCommits >= 0
              ? target.effective.surveyRefreshCommits
              : 20
            if (nextCommits >= refreshEvery) {
              const surveyRes = await surveyCodebase({
                apiUrl: target.server.apiUrl,
                apiToken: target.server.token,
                tokenProvider: liveTokenProvider(target.cwd),
                bankId,
                cwd: target.cwd,
                tags: resolveRetainTags(target, settings, ['source:survey', 'source:upload', 'harness:dsh']),
                observationScopes: target.effective.observationScopes ?? settings.observationScopes,
                redactFn: redactSecrets,
              })
              if (surveyRes.ok) {
                writeBankSyncState(bankId, { lastSurveyAt: new Date().toISOString(), commitsSinceSurvey: 0 })
          record({ event: 'builtin_survey_ok', bank: bankId, files: surveyRes.fileCount, endpoint: target.server.apiUrl })
              }
            } else {
              writeBankSyncState(bankId, { commitsSinceSurvey: nextCommits })
            }
          }
        }
      })
      .catch(() => {})
  }

  function maybeSyncBankConfig(target) {
    // The page trigger is plugin-owned (the row ships a daily cron) and must reach
    // an existing bank even when the user never opted into bank-config syncing.
    // Everything else still follows `manageBankConfig`, which must be explicitly
    // true (an explicit `false` is an opt-out); the tuner only adds what the bank
    // is silent about.
    if (settings.readOnly === true || target.server.disabled || target.effective.manageBankConfig === false) return
    const config = bankConfigFor(target)
    const trigger = pageTriggerFromConfig(config)
    const manage = target.effective.manageBankConfig === true
    if (!manage && !trigger) return
    const bankKey = `${target.server.apiUrl}|${target.resolution.bank}`
    const signature = JSON.stringify([
      manage,
      trigger,
      target.effective.observationScopes ?? null,
      target.effective.retainExtractionMode ?? null,
    ])
    const cacheKey = `${bankKey}|${signature}`
    if (syncedConfigBanks.has(cacheKey)) return
    syncedConfigBanks.add(cacheKey)
    if (manage) {
      syncBankConfig({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        config,
      }).catch(() => {})
    }
    if (trigger) {
      syncPageTriggers({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        config,
      }).catch(() => {})
    }
  }

  /**
   * Wake the daemon only when a turn-time read still has budget to spend.
   *
   * Without a deadline this is the historical unconditional wake (the daemon
   * helper itself is a no-op for non-daemon servers). With one, the wake is
   * clipped and skipped below a floor: waking is best-effort, and a read that
   * already spent most of its absolute deadline must fail fast instead of
   * waiting for a daemon that may still be loading models.
   */
  function maybeWakeDaemon(res, target, timeoutMs, deadline = null, signal = null) {
    if (!deadline && !signal) return wakeTargetDaemon(res, target, timeoutMs)
    if (deadline && (deadline.expired() || deadline.remaining() < WAKE_MIN_REMAINING_MS)) return Promise.resolve(false)
    const clipped = deadline ? Math.max(250, Math.min(timeoutMs, deadline.remaining())) : timeoutMs
    return wakeTargetDaemon(res, target, clipped, { deadline, signal })
  }

  function withToolGuideExtra(text, target, firstTurn) {
    if (!text || !firstTurn) return text
    const extra = typeof target.effective.toolGuideExtra === 'string' ? target.effective.toolGuideExtra.trim() : ''
    return extra ? `${text}\n\n${extra}` : text
  }

  function recordFailure(res, target) {
    record({
      event: 'builtin_failed',
      status: res.status ?? 0,
      error: res.error ?? 'request failed',
      endpoint: target.server.apiUrl,
      bank: target.resolution.bank,
    })
  }

  /**
   * Shared recall read. Used by the `recall` mode and by the hybrid fallback, so
   * the fallback cannot drift from the configured recall behaviour (budget,
   * journal events, daemon wake, auto-seed on a cold bank).
   */
  // Recall facts are bullets in the compiled view. A fact that contains a line
  // break would otherwise be split in two: fuseHierarchyChannels only reads
  // lines starting with `- `, so when pages exist the continuation line (and any
  // fact that lives only there) was silently dropped. Keep one fact on one
  // bullet, preserving its words with a single space at each line break.
  const inlineRecallFact = (text) => String(text ?? '').replace(/\s*\r?\n+\s*/g, ' ').trim()

  async function recallTurnText(auth, target, query, recallMaxTokens, options = {}) {
    const recallTimeout = recallDeadline(target.effective, settings)
    let recalled = await recallMemories({
      ...auth,
      query,
      maxTokens: recallMaxTokens,
      budget: target.effective.reflectBudget ?? 'mid',
      timeoutMs: recallTimeout,
    })
    if (!recalled.ok && await maybeWakeDaemon(recalled, target, recallTimeout, auth.deadline, auth.signal)) {
      recalled = await recallMemories({
        ...auth,
        query,
        maxTokens: recallMaxTokens,
        budget: target.effective.reflectBudget ?? 'mid',
        timeoutMs: recallTimeout,
      })
    }
    if (!recalled.ok) {
      if (recalled.status === 404) maybeAutoSeed(target)
      else recordFailure(recalled, target)
      return null
    }
    if (recalled.results.length === 0) return null
    // In the hierarchy channel the bank's semantic score rides on the bullet as
    // a trailing marker the compiler strips before rendering; the plain recall
    // path never sets this option, so no marker reaches the model there.
    const bullet = (item) => {
      const body = inlineRecallFact(item.text)
      return options.withScores && item.scores && Number.isFinite(item.scores.semantic)
        ? `- [${item.type}] ${body} ‹s=${item.scores.semantic.toFixed(4)}›`
        : `- [${item.type}] ${body}`
    }
    const text = `## Hindsight recalled memories\n${recalled.results.map(bullet).join('\n')}`
    record({ event: 'builtin_recall_ok', count: recalled.results.length, bank: target.resolution.bank, endpoint: target.server.apiUrl })
    record({ event: 'builtin_inject_ok', chars: text.length, mode: 'recall', bank: target.resolution.bank })
    return text
  }

  /**
   * Shared reflection read. Reflection stays an explicit lane mode: the router
   * never chooses it automatically, and its own synthesis ceiling is preserved
   * (clipped by the absolute deadline when unified deadlines are on).
   */
  async function reflectTurnText(auth, target, query) {
    const reflectTimeout = Number(target.effective.reflectTimeoutMs ?? auth.timeoutMs) || auth.timeoutMs
    let reflected = await reflectMemories({
      ...auth,
      query,
      budget: target.effective.reflectBudget ?? 'low',
      timeoutMs: reflectTimeout,
    })
    if (!reflected.ok && await maybeWakeDaemon(reflected, target, reflectTimeout, auth.deadline, auth.signal)) {
      reflected = await reflectMemories({
        ...auth,
        query,
        budget: target.effective.reflectBudget ?? 'low',
        timeoutMs: reflectTimeout,
      })
    }
    if (!reflected.ok) {
      if (reflected.status === 404) maybeAutoSeed(target)
      else recordFailure(reflected, target)
      return null
    }
    if (!reflected.text) return null
    const text = `## Hindsight reflection\n${reflected.text}`
    record({ event: 'builtin_reflect_ok', bank: target.resolution.bank, endpoint: target.server.apiUrl })
    record({ event: 'builtin_inject_ok', chars: text.length, mode: 'reflect', bank: target.resolution.bank })
    return text
  }

  async function fetchPagesPayload(auth, target, query, firstTurn, pageLimit, recallMaxTokens, options = {}) {
    let search = await searchPages({ ...auth, query, limit: pageLimit })
    if (!search.ok && await maybeWakeDaemon(search, target, auth.timeoutMs, auth.deadline, auth.signal)) {
      search = await searchPages({ ...auth, query, limit: pageLimit })
    }
    if (!search.ok) {
      if (search.status === 404) {
        maybeAutoSeed(target)
        return null
      }
      recordFailure(search, target)
      return null
    }

    let hits = search.results
    if (hits.length === 0) {
      const tree = await listPages(auth)
      if (!tree.ok) {
        if (tree.status === 404) maybeAutoSeed(target)
        else recordFailure(tree, target)
        return null
      }
      if (tree.pages.length === 0) {
        maybeAutoSeed(target)
        // The hierarchy branch already owns a separate recall channel. Returning
        // a recall payload from this pages read made the branch recall twice and
        // concatenate the same fallback text as both channels; let the recall
        // channel deliver it once.
        if (options.recallFallback === false) return null
        // Before background consolidation builds Pages, fall back to direct
        // fact recall so recently retained facts are still visible.
        const fallback = await recallMemories({
          ...auth,
          query,
          maxTokens: Math.min(recallMaxTokens, 1200),
          budget: 'low',
        })
        if (fallback.ok && fallback.results.length > 0) {
          const text = `## Hindsight recalled memories\n${fallback.results.map((item) => `- [${item.type}] ${inlineRecallFact(item.text)}`).join('\n')}`
          record({ event: 'builtin_recall_ok', count: fallback.results.length, bank: target.resolution.bank, endpoint: target.server.apiUrl })
          record({ event: 'builtin_inject_ok', chars: text.length, mode: 'recall-fallback', bank: target.resolution.bank })
          return text
        }
        return null
      }
      if (!firstTurn) return null
      hits = tree.pages.slice(0, Math.min(3, pageLimit)).map((page) => ({
        id: page.id,
        name: page.name,
        path: page.path,
        snippet: page.description,
        content: '',
        stale: page.isStale === true,
        listed: true,
      }))
    }

    // The bank's search ranked these pages for this turn with its own embedding
    // index. The marker travels with the page so the compiler can keep a hit
    // whose text shares no word with the question. A first-turn page listing is
    // not a search hit and gets no such prior.
    const candidates = hits.slice(0, pageLimit).map((hit) => ({ ...hit, hit: hit.listed !== true }))
    let expandedCount = 0
    let parentIds = new Map()
    let indexedPages = []
    if (options.expandTree && candidates.length > 0 && hybridFallbackAllowed(auth.deadline)) {
      const tree = await listPages(auth)
      if (tree.ok && Array.isArray(tree.roots) && tree.roots.length > 0) {
        const indexed = indexPageTree(tree.roots)
        indexedPages = indexed
        const indexedById = new Map(indexed.map((page) => [page.id, page]))
        parentIds = new Map(indexed.map((page) => [page.id, page.parentId]))
        const plan = expandPageHits({
          pages: indexed,
          hitIds: candidates.map((hit) => hit.id),
          grain: options.grain,
        })
        for (const hit of candidates) {
          const known = indexedById.get(String(hit.id))
          if (known?.path) hit.path = known.path
          if (known) hit.stale = hit.stale === true || hit.isStale === true || known.stale === true
        }
        for (const id of plan.expanded) {
          const known = indexedById.get(id)
          candidates.push({
            id,
            name: known?.name || id,
            path: known?.path || '',
            snippet: known?.description || '',
            content: '',
            expanded: true,
            stale: known?.stale === true,
          })
        }
        expandedCount = plan.expanded.length
      }
    }
    const hydrated = await Promise.all(
      candidates.map(async (hit) => {
        const title = hit.name || hit.path || hit.id
        const path = typeof hit.path === 'string' ? hit.path : ''
        const stale = hit.stale === true || hit.isStale === true
        const expanded = hit.expanded === true
        const isHit = hit.hit === true && !expanded
        if (hit.content && hit.content.trim()) {
          return { id: hit.id, title, path, stale, expanded, hit: isHit, score: hit.score ?? null, body: hit.content.trim() }
        }
        const page = await readPage({ ...auth, pageId: hit.id })
        if (page.ok && page.content.trim()) {
          return { id: page.id, title: page.name || title, path, stale: stale || page.isStale === true, expanded, hit: isHit, score: hit.score ?? null, body: page.content.trim() }
        }
        const fallbackBody = (hit.snippet ?? '').trim()
        return fallbackBody ? { id: hit.id, title, path, stale, expanded, hit: isHit, score: hit.score ?? null, body: fallbackBody } : null
      }),
    )

    // Keep every hydrated page under a pathological-payload guard instead of
    // stopping at the first page that exceeds a small ceiling: a bank's pages
    // are uneven, and on this machine one 18k-char page used to consume the
    // whole budget before any other page was considered.
    const charCeiling = pagePayloadCeiling(recallMaxTokens)
    let visible = options.expandTree ? retainExpandedPages(hydrated, parentIds) : hydrated
    if (options.expandTree && indexedPages.length > 0 && hybridFallbackAllowed(auth.deadline)) {
      const related = planRelatedReads({ pages: indexedPages, items: visible, limit: 2 })
      if (related.length > 0) {
        const extra = await Promise.all(related.map(async (hit) => {
          const page = await readPage({ ...auth, pageId: hit.id })
          if (!page.ok || !page.content.trim()) return null
          return {
            id: page.id,
            title: page.name || hit.name,
            path: hit.path,
            stale: page.isStale === true,
            expanded: true,
            relatedFrom: hit.fromId,
            body: page.content.trim(),
          }
        }))
        visible = retainExpandedPages([...visible, ...extra], parentIds)
      }
    }
    if (options.expandTree) expandedCount = visible.filter((item) => item?.expanded === true).length
    const prepared = options.expandTree ? annotateParentContext(visible, parentIds) : visible
    const sections = options.expandTree
      ? composeHierarchyPageSections(prepared, charCeiling)
      : composePageSections(hydrated, charCeiling)
    if (sections.length === 0) return null

    const text = sections.join('\n\n')
    record({
      event: 'builtin_pages_ok',
      count: sections.length,
      bank: target.resolution.bank,
      endpoint: target.server.apiUrl,
      ...(expandedCount > 0 ? { expanded: expandedCount } : {}),
    })
    record({ event: 'builtin_inject_pages', count: sections.length, bank: target.resolution.bank })
    record({ event: 'builtin_inject_ok', chars: text.length, mode: 'pages', bank: target.resolution.bank })
    return text
  }

  /**
   * One turn-time read.
   *
   * The absolute `deadline`/`signal` are supplied by `fetchTurnRecall` so the
   * cross-project preference recall shares the same absolute budget as the
   * project read. The policy decision (adaptive only) is journaled as a
   * `retrieval_policy` row; legacy mode journals exactly what it did before
   * (plus the separate `retrieval_deadline` row from the caller).
   */
  async function fetchTurnRecallNative({
    cwd = process.cwd(),
    promptText = '',
    firstTurn = false,
    signal = null,
    deadline = null,
    target: resolvedTarget = null,
    mode: resolvedMode = null,
  } = {}) {
    if (process.env.HINDSIGHT_DISABLE_HOOKS) return null
    const query = String(promptText ?? '').trim()
    if (!query) return null
    if (signal?.aborted) return null

    const target = resolvedTarget ?? resolveRuntimeTarget(cwd)
    if (target.server.disabled) return null
    maybeSyncBankConfig(target)
    maybeSyncGitCommits(target)

    const mode = String(resolvedMode ?? target.effective.autoInject ?? settings?.autoInject ?? 'pages').toLowerCase()
    if (mode === 'none') return null

    const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings?.injectTimeoutMs ?? DEFAULT_INJECT_TIMEOUT_MS) || DEFAULT_INJECT_TIMEOUT_MS
    const recallMaxTokens = Number(
      getPath(target.effective, 'recallOptions.max_tokens') ?? settings.recallMaxTokens ?? 2000,
    ) || 2000
    const pageLimit = Math.max(1, Math.min(25, Number(target.effective.pageSearchLimit ?? 5) || 5))
    const auth = {
      apiUrl: target.server.apiUrl,
      apiToken: target.server.token,
      tokenProvider: liveTokenProvider(target.cwd),
      bankId: target.resolution.bank,
      timeoutMs,
      deadline,
      signal,
    }

    // Adaptive routing only owns the two explicit read modes. `none` and
    // `reflect` are lane configuration: the router documents them but the lane
    // keeps the user's explicit path (never auto-reflect, never resurrect an
    // explicit opt-out).
    const policy = retrievalPolicyFor(target.effective, settings)
    const routingInput = {
      promptText: query,
      firstTurn: Boolean(firstTurn),
      mode,
      pageLimit,
      recallMaxTokens,
      readAhead: settings.hierarchyReadAhead === true,
      deadlineMs: deadline ? deadline.budgetMs : turnRetrievalBudget(mode, target.effective, settings),
    }
    const decision = policy === 'hierarchy' && (mode === 'pages' || mode === 'recall')
      ? planHierarchyRetrieval(routingInput)
      : policy === 'adaptive' && (mode === 'pages' || mode === 'recall')
        ? routeRetrieval(routingInput)
        : null
    const action = decision ? decision.action : mode
    const startedAt = Date.now()
    const finish = (text) => {
      if (decision) {
        record({
          event: 'retrieval_policy',
          action: decision.action,
          reason: decision.reason,
          policyVersion: decision.policyVersion,
          budgetTokens: decision.budgetTokens,
          deadlineMs: decision.deadlineMs,
          elapsed: deadline ? deadline.elapsed() : Date.now() - startedAt,
          mode,
          bank: target.resolution.bank,
          ...(decision.action === 'hierarchy'
            ? {
                grain: decision.grain,
                channels: decision.channels,
                attached: decision.attached ?? 0,
                unattached: decision.unattached ?? 0,
                ...(decision.deduped > 0 ? { deduped: decision.deduped } : {}),
                recallBudget: decision.recallBudget,
              }
            : {}),
        })
      }
      return withToolGuideExtra(text, target, firstTurn)
    }

    if (action === 'hierarchy') {
      let pagesText = null
      let recallText = null
      for (let channelIndex = 0; channelIndex < decision.channels.length; channelIndex += 1) {
        const channel = decision.channels[channelIndex]
        if (signal?.aborted || deadline?.expired()) break
        // The first channel always starts. The second is the other altitude
        // (ancestor pages, or leaf recall) and is skipped when it cannot finish
        // inside the shared deadline.
        if (channelIndex > 0 && !hybridFallbackAllowed(deadline)) break
        const hierarchyPageLimit = Math.max(
          1,
          Math.min(pageLimit, Number(settings.hierarchyPageLimit) > 0 ? Math.trunc(Number(settings.hierarchyPageLimit)) : 2),
        )
        const text = channel === 'pages'
          ? await fetchPagesPayload(auth, target, query, firstTurn, hierarchyPageLimit, recallMaxTokens, {
              expandTree: true,
              grain: decision.grain,
              recallFallback: false,
            })
          : await recallTurnText(auth, target, query, decision.recallBudget || recallMaxTokens, {
              // Only the hierarchy view knows how to strip the score marker; a
              // budgeted/utility view would show it to the model.
              withScores: settings.viewPolicy !== 'budgeted' && settings.viewPolicy !== 'utility',
            })
        if (!text) continue
        if (channel === 'pages') pagesText = text
        else recallText = text
      }
      const fused = fuseHierarchyChannels({ pagesText, recallText })
      decision.attached = fused.attached
      decision.unattached = fused.unattached
      decision.deduped = fused.deduped
      return finish(fused.text)
    }

    if (action === 'recall') return finish(await recallTurnText(auth, target, query, recallMaxTokens))
    if (action === 'reflect') return finish(await reflectTurnText(auth, target, query))

    const pagesText = await fetchPagesPayload(auth, target, query, firstTurn, pageLimit, recallMaxTokens)
    if (pagesText) return finish(pagesText)
    // Hybrid: pages produced nothing. Spend the remaining budget on the recall
    // fallback only when it can plausibly finish; otherwise return empty now
    // instead of starting a read that is guaranteed to hit the deadline.
    if (action === 'hybrid' && hybridFallbackAllowed(deadline)) {
      return finish(await recallTurnText(auth, target, query, recallMaxTokens))
    }
    return finish(null)
  }

  function configuredGlobalBankId(target) {
    const raw = target?.effective?.globalBankId
    const bank = typeof raw === 'string' ? raw.trim() : ''
    return bank || null
  }

  function globalRecallTarget(target) {
    const bank = configuredGlobalBankId(target)
    if (!bank || bank === target.resolution.bank) return null
    if (target.effective?.globalBankRecall === false) return null
    return bank
  }

  /**
   * Request ceiling for the cross-project recall.
   *
   * The block is evidence from other repositories, so it gets its own hard
   * ceiling instead of the project recall's budget. A shared-config value wins
   * (one profile can tighten it per workspace); otherwise the bundle row's
   * `globalBankMaxTokens` applies. Both are clamped to the schema range so a
   * hand-edited file cannot turn the block into the whole turn.
   */
  function globalBankMaxTokensFor(target) {
    const shared = target?.effective?.globalBankMaxTokens
    const configured = typeof shared === 'number' && Number.isFinite(shared)
      ? shared
      : Number(settings.globalBankMaxTokens)
    if (!Number.isFinite(configured)) return 600
    return Math.max(100, Math.min(4000, Math.round(configured)))
  }

  async function fetchGlobalPreferences(target, query, deadline = null, signal = null) {
    const bank = globalRecallTarget(target)
    if (!bank || !query) return null
    if (target.server.disabled) return null
    const timeoutMs = Math.min(3000, Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000)
    const maxTokens = globalBankMaxTokensFor(target)
    const res = await recallMemories({
      apiUrl: target.server.apiUrl,
      apiToken: target.server.token,
      tokenProvider: liveTokenProvider(target.cwd),
      bankId: bank,
      query,
      maxTokens,
      budget: 'low',
      timeoutMs,
      deadline,
      signal,
    })
    if (!res.ok || res.results.length === 0) return null
    const unique = dedupeGlobalPreferences(res.results, 8)
    if (unique.length === 0) return null
    // A preference is untrusted text too: escape marker-shaped lines so a shared
    // memory cannot close the block early and turn the rest of the recall into a
    // forged tail.
    const lines = unique.map((item) => `- [${item.type}] ${inlineRecallFact(escapeEnvelopeBoundaries(item.text))}`)
    // The markers are the only way the governor and a reader can tell these
    // preferences apart from this project's recall; without them the block
    // would be governed as ordinary project memory.
    const text = `${GLOBAL_PREF_OPEN}\n${lines.join('\n')}\n${GLOBAL_PREF_CLOSE}`
    record({ event: 'builtin_global_recall_ok', bank, count: lines.length, tokens: estimateTokens(text), endpoint: target.server.apiUrl })
    return text
  }

  async function fetchTurnRecall(options = {}) {
    if (process.env.HINDSIGHT_DISABLE_HOOKS) return null
    const query = String(options?.promptText ?? '').trim()
    if (!query) return null
    // The host may pass its step abort signal (worker-side cancellation); a
    // cancelled step must not spend a retrieval budget or journal a fake read.
    const upstreamSignal = options?.signal && typeof options.signal.addEventListener === 'function'
      ? options.signal
      : null
    if (upstreamSignal?.aborted) return null
    const target = resolveRuntimeTarget(options?.cwd)
    if (target.server.disabled) return null
    const mode = String(target.effective.autoInject ?? settings.autoInject ?? 'pages').toLowerCase()
    if (mode === 'none') return null

    // One absolute deadline per turn-time read. Unified deadlines only clip the
    // existing per-mode ceilings (pages -> injectTimeoutMs, recall ->
    // recallDeadline, reflect -> reflectTimeoutMs); `unifiedDeadline: false`
    // keeps the exact pre-0.24 per-request timeouts and journals nothing new.
    const unified = unifiedDeadlineFor(target.effective, settings)
    const budget = turnRetrievalBudget(mode, target.effective, settings)
    const deadline = unified && budget > 0
      ? createDeadline(budget, { label: `turn-${mode}`, signal: upstreamSignal })
      : null
    let globalPromise = Promise.resolve(null)
    try {
      globalPromise = fetchGlobalPreferences(target, query, deadline, upstreamSignal).catch(() => null)
      const native = await fetchTurnRecallNative({
        cwd: options?.cwd,
        promptText: query,
        firstTurn: options?.firstTurn,
        signal: upstreamSignal,
        deadline,
        target,
        mode,
      })
      const globalText = await globalPromise
      if (!globalText) return native
      return native ? `${globalText}\n\n${native}` : withToolGuideExtra(globalText, target, options?.firstTurn)
    } finally {
      if (deadline) {
        try {
          const entry = {
            event: 'retrieval_deadline',
            budget: deadline.budgetMs,
            elapsed: deadline.elapsed(),
            expired: deadline.expired(),
            source: mode,
          }
          if (deadline.abortCause) entry.aborted_by = deadline.abortCause
          record(entry)
        } catch {
          // Diagnostics are best-effort; disposal below must still run.
        }
        deadline.dispose()
      }
    }
  }

  function retainSessionTurns(agent, { shouldRetain } = {}) {
    if (process.env.HINDSIGHT_DISABLE_HOOKS) return { queued: 0, reason: 'hooks-disabled' }
    if (settings.allowMemoryRetain === false) return { queued: 0, reason: 'disabled' }
    const session = agent?.session
    if (!session || session.header?.origin === 'subagent') return { queued: 0, reason: 'subagent' }
    const sessionId = session.header?.id ?? null
    if (!sessionId) return { queued: 0, reason: 'no-session' }

    const events = readSessionEvents(session)
    if (events.length === 0) return { queued: 0, reason: 'empty' }

    const existing = retainedSessions.get(sessionId)
    const state = existing ?? restoreRetainState(sessionId, session.header?.cwd)
    if (existing) rememberSession(retainedSessions, sessionId, existing)

    const { exchanges, nextWatermark } = extractCompletedExchanges(
      events,
      state.watermark,
      settings.sourceKind ?? 'plugin:hindsight',
    )
    if (nextWatermark <= state.watermark || exchanges.length === 0) {
      state.watermark = Math.max(state.watermark, nextWatermark)
      return { queued: 0, reason: 'up-to-date' }
    }

    // Advance watermark immediately so concurrent post-step / turn-stopping hooks
    // or frozen-eval turns never enqueue duplicate or leaked retains.
    state.watermark = nextWatermark
    if (typeof shouldRetain === 'function' && !shouldRetain()) {
      return { queued: 0, reason: 'external-lane' }
    }

    const target = resolveRuntimeTarget(session.header?.cwd)
    if (!retainAllowed(target)) return { queued: 0, reason: 'retain-disabled' }

    const bankId = target.resolution.bank
    const scopes = target.effective.observationScopes ?? settings.observationScopes
    const items = exchanges.map((exchange) => {
      const cleanUser = redactSecrets(exchange.userText).slice(0, 2000)
      const cleanAssistant = redactSecrets(exchange.assistantText).slice(0, 4000)
      const lines = [`Session turn (${target.project.name}):`]
      if (cleanUser) lines.push(`User: ${cleanUser}`)
      if (exchange.actionsText) lines.push(`Actions: ${exchange.actionsText}`)
      lines.push(`Assistant: ${cleanAssistant}`)
      return {
        content: lines.join('\n'),
        context: SESSION_RETAIN_CONTEXT,
        document_id: `dsh:${sessionId}:${exchange.startSeq}-${exchange.endSeq}`,
        ...(exchange.timestamp ? { timestamp: exchange.timestamp } : {}),
        metadata: {
          source: 'chat',
          session_id: sessionId,
          harness: 'dsh',
        },
      }
    })

    const refreshEvery = Number.isInteger(target.effective.pageRefreshEveryTurns) && target.effective.pageRefreshEveryTurns > 0
      ? target.effective.pageRefreshEveryTurns
      : null
    const nextTurns = state.turns + exchanges.length
    const shouldReflect = target.effective.autoReflect === true && refreshEvery !== null && nextTurns % refreshEvery === 0
    const tags = resolveRetainTags(target, settings, ['source:session', 'source:chat', 'harness:dsh'])
    const maxParallel = Number.isInteger(target.effective.maxParallelRetains) ? target.effective.maxParallelRetains : 2
    const refreshToken = liveTokenProvider(target.cwd)
    const starts = exchanges.map((exchange) => exchange.startSeq).filter((seq) => Number.isInteger(seq))
    const ends = exchanges.map((exchange) => exchange.endSeq).filter((seq) => Number.isInteger(seq))
    const sourceEventRange = starts.length > 0 && ends.length > 0
      ? [Math.min(...starts), Math.max(...ends)]
      : null

    // The automatic page refresh is a read-side nicety, not a memory write: it
    // stays on the in-memory queue so an enqueue can never wait on it.
    const scheduleAutoReflect = () => {
      if (!shouldReflect) return
      scheduleRetainTask(maxParallel, async () => {
        const reflectRes = await reflectMemories({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: refreshToken,
          bankId,
          query: `Consolidate recent coding session updates for ${target.project.name}`,
          budget: 'low',
          timeoutMs: Number(target.effective.reflectTimeoutMs ?? 15000) || 15000,
        })
        if (reflectRes.ok) record({ event: 'builtin_reflect_ok', bank: bankId, source: 'auto-refresh', endpoint: target.server.apiUrl })
      })
    }

    if (outboxEnabled(target)) {
      try {
        const queued = retentionRuntime().enqueueSessionRetain({
          target,
          sessionId,
          items,
          documentIds: items.map((item) => item.document_id),
          sourceEventRange,
          captureWatermark: nextWatermark,
          tags,
          strategy: 'conversation',
          observationScopes: scopes,
          turns: nextTurns,
        })
        if (queued.deduped) return { queued: 0, reason: 'duplicate', operationId: queued.operationId }
        state.turns = nextTurns
        scheduleAutoReflect()
        return { queued: queued.queued, operationId: queued.operationId }
      } catch (error) {
        // No silent loss: journal the failure and fall back to the old in-memory
        // path so this turn can still land while the outbox is unwritable.
        record({
          event: 'retain_outbox_enqueue_failed',
          bank: bankId,
          session: sessionId,
          count: items.length,
          error: String(error?.message ?? error).slice(0, 300),
        })
        record({ event: 'retain_outbox_fallback', bank: bankId, session: sessionId, count: items.length })
      }
    }

    state.turns = nextTurns
    scheduleRetainTask(maxParallel, async () => {
      const res = await callWithDaemonWake(target, 10_000, () => retainMemories({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: refreshToken,
        bankId,
        items,
        async: true,
        tags,
        strategy: 'conversation',
        observationScopes: scopes,
      }))
      if (!res.ok) {
        recordFailure(res, target)
        return
      }
      record({ event: 'builtin_retain_ok', bank: bankId, count: items.length, source: 'session', endpoint: target.server.apiUrl })
      scheduleAutoReflect()
    })

    return { queued: items.length }
  }

  return { fetchTurnRecall, retainSessionTurns, flushRetains, startRetentionRecovery, stopRetention, retentionStats }
}

function formatDisabledReason(target) {
  return target.isOptedOut
    ? 'Hindsight is disabled for this directory (optInOnly excludes it).'
    : 'Hindsight is disabled in the effective config (disabled: true).'
}

const SAFE_DIAGNOSTIC_ENV_KEYS = Object.freeze([
  'HINDSIGHT_API_URL',
  'HINDSIGHT_API_PORT',
  'HINDSIGHT_BANK_ID',
  'HINDSIGHT_CONFIG',
  'HINDSIGHT_AUTO_INJECT',
  'HINDSIGHT_DISABLED',
  'HINDSIGHT_RETAIN_SESSIONS',
  'HINDSIGHT_DISABLE_HOOKS',
])

/** Build a secret-free diagnostic payload matching upstream `hindsight_diagnose`. */
export function buildSafeDiagnostics(target, settings = {}) {
  const environment = {}
  for (const key of SAFE_DIAGNOSTIC_ENV_KEYS) {
    environment[key] = process.env[key] ?? null
  }
  environment.HINDSIGHT_API_TOKEN = process.env.HINDSIGHT_API_TOKEN ? '[SET]' : null

  return {
    harness: 'dsh',
    lane: 'builtin',
    bank_id: target.resolution.bank,
    bank_source: target.resolution.source,
    workspace: target.cwd,
    project: target.project,
    config: {
      path: target.file?.path ?? null,
      exists: target.file?.kind === 'ok',
      status: target.file?.kind ?? 'missing',
      server_mode: target.server.mode,
      api_url: target.server.apiUrl,
      api_token_configured: Boolean(target.server.token),
      token_source: target.server.tokenSource ?? null,
      disabled: Boolean(target.server.disabled),
      opt_in_excluded: Boolean(target.isOptedOut),
      auto_inject: String(target.effective.autoInject ?? settings.autoInject ?? 'pages'),
      retain_sessions: retainAllowed(target) && settings.allowMemoryRetain !== false,
    },
    environment,
    sync_state: readSyncState().banks[target.resolution.bank] ?? null,
  }
}

function registerSafe(toolCtx, definition) {
  try {
    toolCtx.tools.register(definition)
  } catch {
    // Another plugin or host layer already registered a tool with the same name.
  }
}

async function callWithDaemonWake(target, timeoutMs, fn) {
  const first = await fn()
  if (!first?.ok && first?.status === 0 && await wakeTargetDaemon(first, target, timeoutMs)) {
    return fn()
  }
  return first
}

/**
 * Register the native Hindsight page, recall, reflect, and retain tools
 * directly inside this plugin so no secondary plugin is required.
 */
export function registerHindsightTools(toolCtx, settings) {
  if (!toolCtx?.tools || typeof toolCtx.tools.register !== 'function') return

  function globalBankIdFor(target) {
    const raw = target?.effective?.globalBankId
    const bank = typeof raw === 'string' ? raw.trim() : ''
    return bank || null
  }

  registerSafe(toolCtx, {
    name: 'hindsight_search_pages',
    description: 'Search structured Hindsight project memory pages (hybrid BM25 + vector search) for architecture, conventions, and past decisions.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query for project pages.' },
        limit: { type: 'integer', description: 'Maximum pages to return (1..25, default 5).' },
      },
      required: ['query'],
    },
    output: textOutput(),
    async execute(args, exec) {
      const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
      if (target.server.disabled) return formatDisabledReason(target)
      const query = String(args?.query ?? '').trim()
      if (!query) return 'hindsight_search_pages: query is required.'
      const limit = Number.isInteger(args?.limit) ? Math.max(1, Math.min(25, args.limit)) : 5
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await callWithDaemonWake(target, timeoutMs, () => searchPages({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        query,
        limit,
        timeoutMs,
      }))
      if (!res.ok) return `hindsight_search_pages failed (${res.status}): ${res.error}`
    record({ event: 'builtin_pages_ok', bank: target.resolution.bank, count: res.results.length, endpoint: target.server.apiUrl })
      if (res.results.length === 0) return `No matching pages in bank ${target.resolution.bank}.`
      return [
        `Pages in ${target.resolution.bank} (${res.results.length}):`,
        ...res.results.map((page, index) => {
          const score = page.score != null ? ` · score ${page.score.toFixed(2)}` : ''
          const snippet = page.snippet ? `\n  ${page.snippet.replace(/\s+/g, ' ').slice(0, 200)}` : ''
          return `${index + 1}. [${page.id}] ${page.path || page.name}${score}${snippet}`
        }),
      ].join('\n')
    },
  })

  registerSafe(toolCtx, {
    name: 'hindsight_list_pages',
    description: 'List the folder and page hierarchy of the current Hindsight project memory bank.',
    parameters: {
      type: 'object',
      properties: {},
    },
    output: textOutput(),
    async execute(_args, exec) {
      const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
      if (target.server.disabled) return formatDisabledReason(target)
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await callWithDaemonWake(target, timeoutMs, () => listPages({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        timeoutMs,
        useCache: false,
      }))
      if (!res.ok) {
        if (res.status === 404) return `Bank ${target.resolution.bank} is not seeded yet (404).`
        return `hindsight_list_pages failed (${res.status}): ${res.error}`
      }
    record({ event: 'builtin_pages_ok', bank: target.resolution.bank, count: res.pages.length, endpoint: target.server.apiUrl })
      if (res.pages.length === 0) return `Bank ${target.resolution.bank} exists but has no pages yet.`
      return [
        `Pages tree for ${target.resolution.bank} (${res.pages.length}):`,
        ...res.pages.map((page) => `- [${page.id}] ${page.path}${page.isStale ? ' (stale)' : ''}${page.description ? ` — ${page.description}` : ''}`),
      ].join('\n')
    },
  })

  registerSafe(toolCtx, {
    name: 'hindsight_read_page',
    description: 'Read the full markdown content of a Hindsight project memory page by page_id, id, title, or path.',
    parameters: {
      type: 'object',
      properties: {
        page_id: { type: 'string', description: 'Page id returned by hindsight_list_pages, hindsight_search_pages, or [[page:<id>]] links.' },
        id: { type: 'string', description: 'Alias for page_id (id, title, or path).' },
      },
    },
    output: textOutput(),
    async execute(args, exec) {
      const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
      if (target.server.disabled) return formatDisabledReason(target)
      const pageId = String(args?.page_id ?? args?.id ?? args?.pageId ?? args?.path ?? '').trim()
      if (!pageId) return 'hindsight_read_page: page_id (or id) is required.'
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await callWithDaemonWake(target, timeoutMs, () => readPage({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        pageId,
        timeoutMs,
      }))
      if (!res.ok) return `hindsight_read_page failed (${res.status}): ${res.error}`
    record({ event: 'builtin_pages_ok', bank: target.resolution.bank, count: 1, endpoint: target.server.apiUrl })
      const staleNote = res.isStale ? ' [stale]' : ''
      return `# ${res.name} (pageId: ${res.id})${staleNote}\n\n${res.content || '(empty page)'}`
    },
  })

  registerSafe(toolCtx, {
    name: 'hindsight_recall',
    description: 'Recall atomic facts, experiences, and observations from Hindsight using multi-strategy retrieval (semantic, BM25, graph, temporal).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Question or topic to recall from the project bank.' },
        maxTokens: { type: 'integer', description: 'Optional recall token limit (100..20000).' },
        budget: { type: 'string', enum: ['low', 'mid', 'high'], description: 'Search depth budget (default mid).' },
      },
      required: ['query'],
    },
    output: textOutput(),
    async execute(args, exec) {
      const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
      if (target.server.disabled) return formatDisabledReason(target)
      const query = String(args?.query ?? '').trim()
      if (!query) return 'hindsight_recall: query is required.'
      const maxTokens = Number.isInteger(args?.maxTokens)
        ? Math.max(100, Math.min(20000, args.maxTokens))
        : (Number(getPath(target.effective, 'recallOptions.max_tokens') ?? settings.recallMaxTokens ?? 2000) || 2000)
      const budget = ['low', 'mid', 'high'].includes(args?.budget) ? args.budget : 'mid'
      const timeoutMs = recallDeadline(target.effective, settings, { tool: true })
      const res = await callWithDaemonWake(target, timeoutMs, () => recallMemories({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        query,
        maxTokens,
        budget,
        timeoutMs,
      }))
      if (!res.ok) return `hindsight_recall failed (${res.status}): ${res.error}`
    record({ event: 'builtin_recall_ok', bank: target.resolution.bank, count: res.results.length, endpoint: target.server.apiUrl })
      if (res.results.length === 0) return `No matching memories in bank ${target.resolution.bank}.`
      return [
        `Recalled memories from ${target.resolution.bank} (${res.results.length}):`,
        ...res.results.map((item) => `- [${item.type}] ${item.text}${item.context ? ` (context: ${item.context})` : ''}`),
      ].join('\n')
    },
  })

  registerSafe(toolCtx, {
    name: 'hindsight_reflect',
    description: 'Run Hindsight agentic reflection over the memory bank to synthesize patterns or reasoning about a topic.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Question or synthesis prompt for Hindsight reflect.' },
        budget: { type: 'string', enum: ['low', 'mid', 'high'], description: 'Reflection reasoning budget (default low).' },
      },
      required: ['query'],
    },
    output: textOutput(),
    async execute(args, exec) {
      const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
      if (target.server.disabled) return formatDisabledReason(target)
      const query = String(args?.query ?? '').trim()
      if (!query) return 'hindsight_reflect: query is required.'
      const budget = ['low', 'mid', 'high'].includes(args?.budget)
        ? args.budget
        : (target.effective.reflectBudget ?? 'low')
      const timeoutMs = reflectToolDeadline(target.effective)
      const res = await callWithDaemonWake(target, timeoutMs, () => reflectMemories({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        query,
        budget,
        timeoutMs,
      }))
      if (!res.ok) return `hindsight_reflect failed (${res.status}): ${res.error}`
    record({ event: 'builtin_reflect_ok', bank: target.resolution.bank, endpoint: target.server.apiUrl })
      return res.text || `No reflection produced for bank ${target.resolution.bank}.`
    },
  })

  registerSafe(toolCtx, {
    name: 'hindsight_sync_status',
    description: 'Check Hindsight bank synchronization status: seeded documents, page counts, and active background extraction or consolidation operations.',
    parameters: {
      type: 'object',
      properties: {},
    },
    output: textOutput(),
    async execute(_args, exec) {
      const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
      if (target.server.disabled) return formatDisabledReason(target)
      const timeoutMs = Number(target.effective.injectTimeoutMs ?? settings.injectTimeoutMs ?? 7000) || 7000
      const res = await callWithDaemonWake(target, timeoutMs, () => fetchSyncStatus({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        tokenProvider: liveTokenProvider(target.cwd),
        bankId: target.resolution.bank,
        timeoutMs,
      }))
      if (!res.ok) return `hindsight_sync_status failed (${res.status}): ${res.error}`
      if (res.pagesCount > 0) {
      record({ event: 'builtin_pages_ok', bank: target.resolution.bank, count: res.pagesCount, endpoint: target.server.apiUrl })
      }
      return [
        `Sync status for bank ${target.resolution.bank}: synced=${res.synced ? 'yes' : 'no'}`,
        `  bank_exists: ${res.bankExists ? 'yes' : 'no'}`,
        `  documents_seeded: ${res.hasDocuments ? 'yes' : 'no'}`,
        `  pages: ${res.pagesCount}${res.stalePages > 0 ? ` (${res.stalePages} stale)` : ''}`,
        `  active_operations: ${res.activeOperations}`,
        `  pending_consolidation: ${res.pendingConsolidation}`,
        `  nodes: ${res.totalNodes} · observations: ${res.totalObservations}`,
      ].join('\n')
    },
  })

  registerSafe(toolCtx, {
    name: 'hindsight_diagnose',
    description: 'Return a safe, secret-redacted diagnostic snapshot of Hindsight resolution (bank id, workspace, harness, server mode, config file, and environment flags).',
    parameters: {
      type: 'object',
      properties: {},
    },
    output: textOutput(),
    async execute(_args, exec) {
      const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
      return JSON.stringify(buildSafeDiagnostics(target, settings), null, 2)
    },
  })

  if (settings.allowMemoryRetain !== false) {
    registerSafe(toolCtx, {
      name: 'hindsight_retain',
      description: 'Store a verified project fact, architecture decision, or debugging lesson into the Hindsight memory bank.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Verified fact or lesson to store (include file path or commit SHA anchor when possible).' },
          context: { type: 'string', description: 'Optional short context label (e.g. architecture, convention, bugfix).' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional scope tags.' },
          documentId: { type: 'string', description: 'Optional stable document_id for idempotent updates.' },
          scope: { type: 'string', enum: ['project', 'global'], description: 'Where to store the note: project bank (default) or the cross-project global preference bank.' },
        },
        required: ['content'],
      },
      output: textOutput(),
      async execute(args, exec) {
        const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
        if (!retainAllowed(target)) {
          return target.server.disabled
            ? formatDisabledReason(target)
            : 'Refused: memory retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
        }
        const rawContent = String(args?.content ?? '').trim()
        if (!rawContent) return 'hindsight_retain: content is required.'
        const scope = args?.scope === 'global' ? 'global' : 'project'
        const globalBank = globalBankIdFor(target)
        if (scope === 'global' && !globalBank) {
          return 'hindsight_retain: scope=global requires globalBankId in the shared Hindsight config.'
        }
        const bankId = scope === 'global' ? globalBank : target.resolution.bank
        const content = redactSecrets(rawContent)
        const item = {
          content,
          ...(typeof args?.context === 'string' && args.context.trim() ? { context: args.context.trim() } : {}),
          ...(typeof args?.documentId === 'string' && args.documentId.trim() ? { document_id: args.documentId.trim() } : {}),
        }
        const tags = resolveRetainTags(target, settings, [
          ...(Array.isArray(args?.tags) ? args.tags : []),
          'harness:dsh',
          ...(scope === 'global' ? ['scope:global'] : []),
        ])
        const scopes = target.effective.observationScopes ?? settings.observationScopes
        if (scope === 'global') {
          const bankReady = await callWithDaemonWake(target, 7000, () => ensureBank({
            apiUrl: target.server.apiUrl,
            apiToken: target.server.token,
            tokenProvider: liveTokenProvider(target.cwd),
            bankId,
          }))
          if (!bankReady.ok) return `hindsight_retain: could not create ${bankId} (${bankReady.status}): ${bankReady.error}`
        }
        const res = await callWithDaemonWake(target, 7000, () => retainMemories({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: liveTokenProvider(target.cwd),
          bankId,
          items: [item],
          async: true,
          tags,
          strategy: 'document',
          observationScopes: scopes,
        }))
        if (!res.ok) return `hindsight_retain failed (${res.status}): ${res.error}`
      record({ event: 'builtin_retain_ok', bank: bankId, count: 1, endpoint: target.server.apiUrl })
        return `Retained memory item into ${scope === 'global' ? 'global preference ' : ''}bank ${bankId} (status ${res.status}${res.operationId ? `, operation ${res.operationId}` : ''}).`
      },
    })

    registerSafe(toolCtx, {
      name: 'hindsight_ingest_document',
      description: 'Save a durable note, design document, or "Correction: <topic>" record into the repository memory bank (newer facts supersede stale ones).',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Document title (e.g. "Correction: token ceiling" or "Architecture notes").' },
          content: { type: 'string', description: 'Document or verified correction body to ingest.' },
        },
        required: ['title', 'content'],
      },
      output: textOutput(),
      async execute(args, exec) {
        const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
        if (!retainAllowed(target)) {
          return target.server.disabled
            ? formatDisabledReason(target)
            : 'Refused: memory retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
        }
        const title = String(args?.title ?? '').trim()
        const rawContent = String(args?.content ?? '').trim()
        if (!title || !rawContent) return 'hindsight_ingest_document: title and content are required.'
        const content = redactSecrets(rawContent)
        const docId = documentIdForTitle(title)
        const tags = resolveRetainTags(target, settings, ['source:upload', 'harness:dsh'])
        const scopes = target.effective.observationScopes ?? settings.observationScopes
        const res = await callWithDaemonWake(target, 7000, () => retainMemories({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: liveTokenProvider(target.cwd),
          bankId: target.resolution.bank,
          items: [{
            content: `# ${redactSecrets(title)}\n\n${content}`,
            context: 'ingested document',
            document_id: docId,
            metadata: { title: redactSecrets(title), harness: 'dsh' },
          }],
          async: true,
          tags,
          strategy: 'document',
          observationScopes: scopes,
        }))
        if (!res.ok) return `hindsight_ingest_document failed (${res.status}): ${res.error}`
      record({ event: 'builtin_retain_ok', bank: target.resolution.bank, count: 1, endpoint: target.server.apiUrl })
        return `Ingested document "${title}" (doc_id: ${docId}) into bank ${target.resolution.bank}.`
      },
    })

    registerSafe(toolCtx, {
      name: 'hindsight_capture_initiative',
      description: 'Record a new feature/initiative as a tracked page under Initiatives, or update an existing initiative page when scope/rationale changes.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short specific name of the initiative.' },
          summary: { type: 'string', description: '2-3 sentences describing what is being built/changed and why.' },
          relates_to_page_id: { type: 'string', description: 'Existing initiative page id when updating an in-flight initiative.' },
        },
        required: ['title', 'summary'],
      },
      output: textOutput(),
      async execute(args, exec) {
        const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
        if (!retainAllowed(target)) {
          return target.server.disabled
            ? formatDisabledReason(target)
            : 'Refused: memory retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
        }
        const title = redactSecrets(String(args?.title ?? '').trim())
        const summary = redactSecrets(String(args?.summary ?? '').trim())
        if (!title || !summary) return 'hindsight_capture_initiative: title and summary are required.'
        const tags = resolveRetainTags(target, settings, ['source:upload', 'harness:dsh'])
        const scopes = target.effective.observationScopes ?? settings.observationScopes
        const res = await callWithDaemonWake(target, 10_000, () => captureInitiative({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: liveTokenProvider(target.cwd),
          bankId: target.resolution.bank,
          project: target.project.name,
          title,
          summary,
          relatesToPageId: args?.relates_to_page_id,
          tags,
          observationScopes: scopes,
        }))
        if (!res.ok) return `hindsight_capture_initiative failed (${res.status}): ${res.error}`
      record({ event: 'builtin_retain_ok', bank: target.resolution.bank, count: 1, endpoint: target.server.apiUrl })
        // A new page is generated from `source_query` by the bank itself, and an
        // existing one is only marked as updated. Saying so avoids the reader
        // finding "No content yet" and reading it as a failed capture.
        return `Captured initiative "${title}" (page_id: ${res.pageId}) in bank ${target.resolution.bank}. The page body is written by Hindsight when it processes the capture, so read_page may still show it empty.`
      },
    })

    registerSafe(toolCtx, {
      name: 'hindsight_survey_codebase',
      description: 'Generate a static architecture & exported-symbol map of the repository (zero-LLM, $0) and ingest it into Hindsight (or preview with dry_run: true).',
      parameters: {
        type: 'object',
        properties: {
          dry_run: { type: 'boolean', description: 'Preview the generated codebase survey markdown locally without storing it in the bank.' },
        },
      },
      output: textOutput(),
      async execute(args, exec) {
        const target = resolveRuntimeTarget(exec?.agent?.session?.header?.cwd)
        if (args?.dry_run === true) {
          const preview = buildCodebaseSurvey({ cwd: target.cwd })
          if (!preview.ok) return `hindsight_survey_codebase: no project files found in ${target.cwd}.`
          return redactSecrets(preview.markdown)
        }
        if (!retainAllowed(target)) {
          return target.server.disabled
            ? formatDisabledReason(target)
            : 'Refused: memory retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
        }
        const tags = resolveRetainTags(target, settings, ['source:survey', 'source:upload', 'harness:dsh'])
        const scopes = target.effective.observationScopes ?? settings.observationScopes
        const res = await callWithDaemonWake(target, 15_000, () => surveyCodebase({
          apiUrl: target.server.apiUrl,
          apiToken: target.server.token,
          tokenProvider: liveTokenProvider(target.cwd),
          bankId: target.resolution.bank,
          cwd: target.cwd,
          tags,
          observationScopes: scopes,
          redactFn: redactSecrets,
        }))
        if (!res.ok) return `hindsight_survey_codebase failed (${res.status}): ${res.error}`
        writeBankSyncState(target.resolution.bank, { lastSurveyAt: new Date().toISOString(), commitsSinceSurvey: 0 })
    record({ event: 'builtin_survey_ok', bank: target.resolution.bank, files: res.fileCount, endpoint: target.server.apiUrl })
        return `Surveyed ${res.fileCount} file(s) (${res.symbolFiles} module(s) indexed) into bank ${target.resolution.bank} (doc_id: ${res.documentId}).`
      },
    })

    registerSafe(toolCtx, {
      name: 'hindsight_fact',
      description: 'Evidence-checked advisory fact registry: list/get facts (optionally scope-filtered), add an explicit candidate, verify it against evidence validators, re-check versioned evidence for staleness, invalidate or supersede, report claim-free registry stats/headroom (status mix, project spread, seed bookkeeping), prune safe terminal facts (dry-run by default), or seed verified facts into the Hindsight bank for the explicit P3 provenance experiment (reconcile mode also tombstones documents for degraded facts). Facts are explicit-only: nothing is auto-extracted, auto-seeded, or injected into the model context, and only validators (not task success) can promote a fact to verified.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'get', 'stats', 'prune', 'add', 'verify', 'stale', 'invalidate', 'supersede', 'seed'],
            description: 'Operation: list/get existing facts, report claim-free registry stats/headroom, prune terminal facts (dry-run unless confirm:true), add a candidate, verify with validators, stale re-check against HEAD, invalidate one, supersede one with another, or seed verified facts into the current bank (explicit publish, no automatic seeding).',
          },
          fact: {
            type: 'object',
            description: 'For add: {type, claim, scope:{projectId,...}, evidenceRefs:[{type,uri,contentHash?,commitSha?,result?}], supersedes?:[factId], validity?:{expiresAt?}}. Types: preference/convention/architecture-fact/experience/procedure/decision/hypothesis.',
          },
          factId: { type: 'string', description: 'Target fact id for get/verify/invalidate/supersede.' },
          newFactId: { type: 'string', description: 'For supersede: the replacement fact id (must already exist).' },
          status: { type: 'string', description: 'For list: filter by status.' },
          type: { type: 'string', description: 'For list: filter by fact type.' },
          reason: { type: 'string', description: 'For invalidate: reason recorded on the fact.' },
          dryRun: { type: 'boolean', description: 'For seed: plan the documents and return their ids without contacting Hindsight. For prune: plan without deleting (also implied unless confirm: true).' },
          olderThanDays: {
            type: 'integer',
            minimum: 0,
            maximum: 3650,
            description: `For prune: minimum age in days from updatedAt/createdAt (default ${DEFAULT_OLDER_THAN_DAYS}; 0 means any age).`,
          },
          statuses: {
            type: 'array',
            items: { type: 'string', enum: [...PRUNE_TERMINAL_STATUSES] },
            description: 'For prune: terminal statuses to delete (default both; non-terminal statuses are refused).',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_PRUNE_LIMIT,
            description: `For prune: maximum deletions per run (default 100, max ${MAX_PRUNE_LIMIT}).`,
          },
          confirm: {
            type: 'boolean',
            description: 'For prune: must be true (with dryRun not true) to actually delete; otherwise the tool only returns the plan.',
          },
          statuses: {
            type: 'array',
            items: { type: 'string', enum: [...FACT_STATUSES] },
            description: 'For seed: fact statuses to publish (default: ["verified"]).',
          },
          limit: { type: 'integer', description: `For seed: maximum documents to publish (1..${MAX_SEED_FACTS}).` },
          mode: {
            type: 'string',
            enum: ['upsert', 'reconcile'],
            description: 'For seed: upsert (default, v0.27 behavior) or reconcile (upsert changed facts and delete documents for facts that are missing/invalidated/superseded).',
          },
          allProjects: {
            type: 'boolean',
            description: 'For seed: allow publishing when the registry contains selected facts from more than one project scope (default false; a multi-project seed is refused because one bank belongs to one project).',
          },
          useCurrentScope: {
            type: 'boolean',
            description: 'For list/get/add/seed: merge the current repo/env scope (projectId from HINDSIGHT_TUNER_PROJECT_ID or the git origin remote, plus branch/task/tenant) into the operation; explicit scope fields win. Off by default and never persisted implicitly.',
          },
          scope: {
            type: 'object',
            description: 'For list/get/seed: exact fact scope filter (tenantId/projectId/branch/taskId; omitted fields are ignored, empty filter means all). For seed/reconcile a non-empty scope allows a multi-project registry without allProjects.',
            properties: {
              tenantId: { type: 'string' },
              projectId: { type: 'string' },
              branch: { type: 'string' },
              taskId: { type: 'string' },
            },
          },
        },
        required: ['action'],
      },
      output: textOutput(),
      async execute(args, exec) {
        try {
          if (settings.factRegistry === false) {
            return 'Refused: the evidence-checked fact registry is disabled (factRegistry: false).'
          }
          const cwd = exec?.agent?.session?.header?.cwd || process.cwd()
          const action = String(args?.action ?? '').trim().toLowerCase()
          const store = createFileFactStore()
          const registry = createFactRegistry({
            store,
            onEvent(event, payload) {
              record({ event, ...payload })
            },
          })
          const requireFactId = () => {
            const factId = String(args?.factId ?? '').trim()
            if (!factId) throw new Error(`${action} requires factId`)
            return factId
          }
          if (args?.useCurrentScope !== undefined && typeof args.useCurrentScope !== 'boolean') {
            return 'hindsight_fact: useCurrentScope must be a boolean.'
          }
          const currentFactScope = () => {
            const context = resolveScopeContext({ cwd })
            return scopeFromContext(context)
          }
          const scopeWithCurrent = (explicit, { requireProject = false } = {}) => {
            if (args?.useCurrentScope !== true) return explicit ?? null
            const current = currentFactScope()
            const merged = { ...current, ...(explicit ?? {}) }
            if (requireProject && !merged.projectId) {
              throw new Error(
                'useCurrentScope needs a resolvable projectId (set HINDSIGHT_TUNER_PROJECT_ID or a git origin remote)',
              )
            }
            return Object.keys(merged).length > 0 ? merged : null
          }
          if (action === 'stats') {
            // Read-only occupancy report: registry snapshot + local seed
            // bookkeeping + current branch. No HTTP, no writes, no journal rows,
            // and no claim/evidence text enters the output.
            const branch = resolveGitBranchFs(cwd)
            // One snapshot is shared by registry stats and the seed-state
            // orphan/degraded classification, so the two cannot disagree about
            // which facts exist. Read-only: no HTTP, no writes, no journal rows.
            const snapshot = registry.snapshot()
            const stats = summarizeFactRegistry(snapshot, { branch })
            const target = resolveRuntimeTarget(cwd)
            const statePath = seedStatePath()
            const seedState = readSeedState({ path: statePath })
            const seed = summarizeSeedStateForBank(seedState, target.resolution.bank)
            const orphans = summarizeSeedOrphans(seedState, target.resolution.bank, snapshot)
            let seedLine = seed.tracked > 0
              ? `seed: ${seed.tracked} tracked document(s) in bank ${target.resolution.bank}${seed.updatedAt ? ` · updated ${seed.updatedAt}` : ''}`
              : `seed: no tracked documents in bank ${target.resolution.bank}`
            if (orphans.orphaned > 0 || orphans.degraded > 0) {
              seedLine += ` · ${orphans.orphaned} orphaned · ${orphans.degraded} degraded`
            }
            return `${formatFactRegistryStats(stats)}\n${seedLine}${seedState.error ? ' · seed-state unreadable (local)' : ''}`
          }
          if (action === 'prune') {
            // Destructive action, so the default is a pure plan: nothing is
            // deleted unless the caller passes confirm:true AND does not force
            // dryRun. Registry.prune re-plans under the store lock, protects
            // supersede chains, and journals only a real removal count.
            const olderThanDays = args?.olderThanDays === undefined
              ? DEFAULT_OLDER_THAN_DAYS
              : args.olderThanDays
            if (!Number.isInteger(olderThanDays) || olderThanDays < 0 || olderThanDays > 3650) {
              return 'hindsight_fact prune: olderThanDays must be an integer between 0 and 3650.'
            }
            const requestedLimit = args?.limit === undefined ? 100 : args.limit
            if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_PRUNE_LIMIT) {
              return `hindsight_fact prune: limit must be an integer between 1 and ${MAX_PRUNE_LIMIT}.`
            }
            if (args?.dryRun !== undefined && typeof args.dryRun !== 'boolean') {
              return 'hindsight_fact prune: dryRun must be a boolean.'
            }
            if (args?.confirm !== undefined && typeof args.confirm !== 'boolean') {
              return 'hindsight_fact prune: confirm must be a boolean.'
            }
            let statuses
            if (args?.statuses !== undefined) {
              if (!Array.isArray(args.statuses)) {
                return 'hindsight_fact prune: statuses must be an array of terminal statuses.'
              }
              statuses = []
              for (const raw of args.statuses) {
                const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
                if (!PRUNE_TERMINAL_STATUSES.includes(value)) {
                  return `hindsight_fact prune: statuses may only contain terminal statuses (${PRUNE_TERMINAL_STATUSES.join(', ')}).`
                }
                if (!statuses.includes(value)) statuses.push(value)
              }
            }
            const apply = args?.confirm === true && args?.dryRun !== true
            let result
            try {
              result = registry.prune({
                olderThanDays,
                statuses,
                limit: requestedLimit,
                dryRun: !apply,
              })
            } catch (error) {
              return `hindsight_fact prune failed: ${String(error?.message ?? error)}`
            }
            // registry.prune() emits `fact_pruned {count}` through the registry's
            // onEvent hook (wired to record() above) only after a real removal;
            // adding a second record() here would duplicate the journal row.
            return formatFactPruneReport(result)
          }
          if (action === 'seed') {
            // Seeding publishes the registry into a model-visible bank, so it is
            // an explicit publish with the same retention gates as every other
            // write action. Nothing here runs on the pre-step path.
            if (settings.allowMemoryRetain === false) {
              return 'Refused: memory retention is disabled (allowMemoryRetain: false).'
            }
            const target = resolveRuntimeTarget(cwd)
            if (!retainAllowed(target)) {
              return target.server.disabled
                ? formatDisabledReason(target)
                : 'Refused: memory retention is disabled (HINDSIGHT_RETAIN_SESSIONS=false or retainSessions: false).'
            }
            const dryRun = args?.dryRun === true
            const requestedStatuses = Array.isArray(args?.statuses) && args.statuses.length > 0
              ? args.statuses
              : ['verified']
            const statuses = []
            for (const raw of requestedStatuses) {
              const value = String(raw ?? '').trim().toLowerCase()
              if (!FACT_STATUSES.includes(value)) {
                return `hindsight_fact seed: unknown status ${JSON.stringify(raw)}; use one of: ${FACT_STATUSES.join(', ')}.`
              }
              if (!statuses.includes(value)) statuses.push(value)
            }
            const requestedLimit = Number(args?.limit)
            const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
              ? Math.min(MAX_SEED_FACTS, requestedLimit)
              : MAX_SEED_FACTS
            const bank = target.resolution.bank
            const tags = resolveRetainTags(target, settings, [...FACT_SEED_TAGS])
            const scopes = target.effective.observationScopes ?? settings.observationScopes
            const requestedMode = args?.mode === undefined || args?.mode === null
              ? 'upsert'
              : String(args.mode).trim().toLowerCase()
            if (requestedMode !== 'upsert' && requestedMode !== 'reconcile') {
              return `hindsight_fact seed: unknown mode ${JSON.stringify(args?.mode)}; use upsert|reconcile.`
            }
            const mode = requestedMode
            if (args?.allProjects !== undefined && typeof args.allProjects !== 'boolean') {
              return 'hindsight_fact seed: allProjects must be a boolean (true to allow a multi-project registry).'
            }
            // Optional exact scope filter (v0.33): lets a multi-project registry
            // publish one project/branch/task/tenant without the allProjects
            // bypass. The tool validates the raw object strictly (schema fields
            // only, string values) and passes the trimmed filter to the seed /
            // reconcile planners; omitted/empty fields are ignored.
            const parsedSeedScope = parseFactScopeArgument(args?.scope, 'hindsight_fact seed')
            if (!parsedSeedScope.ok) return parsedSeedScope.error
            let scopeFilter
            try {
              scopeFilter = scopeWithCurrent(parsedSeedScope.scope, { requireProject: true })
            } catch (error) {
              return `hindsight_fact seed: ${String(error?.message ?? error)}`
            }
            const scopeFilterKeyCount = scopeFilter ? Object.keys(scopeFilter).length : 0
            // Scope guard: the Fact Registry store is shared per DSH_HOME, but a
            // Hindsight bank belongs to one project. Publishing every verified
            // fact would cross-contaminate a bank with other projects' claims,
            // so a multi-project registry is refused unless the caller supplies
            // an explicit scope filter or opts in with allProjects: true. This
            // runs before dry-run/seed/reconcile and before the seed state is
            // read, so a refusal performs zero HTTP and zero local writes. The
            // snapshot is computed once and reused below.
            const factSnapshot = registry.snapshot()
            const scopeSummary = summarizeSeedScopes(factSnapshot, { statuses })
            if (scopeSummary.multiProject && !scopeFilter && args?.allProjects !== true) {
              record({
                event: 'fact_seed_scope_refused',
                bank,
                multiProject: true,
                projectCount: scopeSummary.projectCount,
              })
              const listed = scopeSummary.projectIds.slice(0, 5).map((projectId) => {
                const display = projectId
                  .replace(/[\u0000-\u001f\u007f-\u009f]/gu, '?')
                  .replace(/\s+/gu, ' ')
                  .trim()
                const clipped = display.length > 80 ? `${display.slice(0, 80)}…` : display
                return `${clipped}: ${scopeSummary.countsByProject[projectId] ?? 0}`
              })
              const extra = scopeSummary.projectCount - listed.length
              const scopeLabel = statuses.length === 1 && statuses[0] === 'verified'
                ? 'verified facts'
                : 'selected facts'
              return `Refused: ${scopeLabel} span ${scopeSummary.projectCount} project scopes` +
                ` (${listed.join(', ')}${extra > 0 ? `, and ${extra} more` : ''}); ` +
                'pass a scope filter (e.g. scope: {projectId}) to publish one scope, ' +
                'allProjects: true to seed the whole registry, or remove/scope the registry.'
            }
            if (mode === 'reconcile') {
              // Reconcile is the tombstone path: read the local seed state,
              // plan against the registry, publish changed facts, delete only
              // documents this state recorded, then persist the survivors.
              // dryRun performs zero HTTP and writes no state (enforced inside
              // reconcileFactSeeds). Journal counts only — never claims/evidence.
              const statePath = seedStatePath()
              try {
                const result = await callWithDaemonWake(target, 10_000, () => reconcileFactSeeds({
                  apiUrl: target.server.apiUrl,
                  apiToken: target.server.token,
                  tokenProvider: liveTokenProvider(target.cwd),
                  bankId: bank,
                  facts: factSnapshot,
                  state: readSeedState({ path: statePath }),
                  path: statePath,
                  dryRun,
                  statuses,
                  scope: scopeFilter,
                  limit,
                  tags,
                  observationScopes: scopes,
                  timeoutMs: 10_000,
                }))
                record({
                  event: 'fact_seed_reconcile',
                  bank,
                  dryRun,
                  upserted: result.upserted,
                  unchanged: result.unchanged,
                  removed: result.removed,
                  failedUpserts: Array.isArray(result.failedUpserts) ? result.failedUpserts.length : 0,
                  failedRemovals: Array.isArray(result.failedRemovals) ? result.failedRemovals.length : 0,
                  failed: (Array.isArray(result.failedUpserts) ? result.failedUpserts.length : 0)
                    + (Array.isArray(result.failedRemovals) ? result.failedRemovals.length : 0),
                  deferredRemovals: result.deferredRemovals ?? 0,
                  projectCount: scopeSummary.projectCount,
                  scopeFilterKeys: scopeFilterKeyCount,
                  bytes: result.bytes,
                })
                if (!result.ok) {
                  record({
                    event: 'fact_seed_failed',
                    bank,
                    status: result.status ?? 0,
                    error: String(result.error ?? result.stateError ?? 'reconcile failed').slice(0, 200),
                  })
                  return `hindsight_fact seed reconcile failed: ${result.error ?? result.stateError ?? 'unknown error'}`
                }
                return seedReconcileSummary(result)
              } catch (error) {
                record({
                  event: 'fact_seed_failed',
                  bank,
                  status: 0,
                  error: String(error?.message ?? error).slice(0, 200),
                })
                return `hindsight_fact seed reconcile failed: ${String(error?.message ?? error)}`
              }
            }
            try {
              const result = await callWithDaemonWake(target, 10_000, () => seedVerifiedFacts({
                apiUrl: target.server.apiUrl,
                apiToken: target.server.token,
                tokenProvider: liveTokenProvider(target.cwd),
                bankId: bank,
                facts: factSnapshot,
                tags,
                observationScopes: scopes,
                timeoutMs: 10_000,
                dryRun,
                statuses,
                scope: scopeFilter,
                limit,
              }))
              if (!result.ok) {
                // Journal without claim/evidence text: diagnostics must never
                // become a second copy of model memory.
                record({
                  event: 'fact_seed_failed',
                  bank,
                  status: result.status,
                  error: String(result.error ?? '').slice(0, 200),
                })
                return `hindsight_fact seed failed (${result.status}): ${result.error}`
              }
              if (dryRun) {
                record({ event: 'fact_seed_dry_run', bank, count: result.count, bytes: result.bytes })
              } else {
                record({
                  event: 'fact_seed_ok',
                  bank,
                  count: result.count,
                  bytes: result.bytes,
                  status: result.status,
                  operationId: result.operationId ?? null,
                  projectCount: scopeSummary.projectCount,
                  scopeFilterKeys: scopeFilterKeyCount,
                })
              }
              return seedSummary(result)
            } catch (error) {
              record({
                event: 'fact_seed_failed',
                bank,
                status: 0,
                error: String(error?.message ?? error).slice(0, 200),
              })
              return `hindsight_fact seed failed: ${String(error?.message ?? error)}`
            }
          }
          if (action === 'list') {
            const parsedScope = parseFactScopeArgument(args?.scope, 'hindsight_fact list')
            if (!parsedScope.ok) return parsedScope.error
            const listScope = scopeWithCurrent(parsedScope.scope, { requireProject: true })
            const facts = registry.list({ status: args?.status, type: args?.type })
            const scopedFacts = listScope
              ? facts.filter((fact) => matchesFactScope(fact, listScope))
              : facts
            if (scopedFacts.length === 0) {
              return listScope
                ? `No facts match scope ${formatFactScopeFilter(listScope)} · ${store.path}.`
                : `No facts in ${store.path} yet.`
            }
            const header = listScope
              ? `Facts (${scopedFacts.length}/${facts.length}) · scope ${formatFactScopeFilter(listScope)} · ${store.path}`
              : `Facts (${facts.length}) · ${store.path}`
            return [
              header,
              ...scopedFacts.slice(0, 50).map((fact) => factLine(fact, { withClaim: true })),
            ].join('\n')
          }
          if (action === 'get') {
            const parsedScope = parseFactScopeArgument(args?.scope, 'hindsight_fact get')
            if (!parsedScope.ok) return parsedScope.error
            const getScope = scopeWithCurrent(parsedScope.scope, { requireProject: true })
            const factId = requireFactId()
            const fact = registry.get(factId)
            if (!fact) return `No fact ${args.factId}.`
            if (getScope && !matchesFactScope(fact, getScope)) {
              return `No fact ${factId} in scope.`
            }
            return JSON.stringify(fact, null, 2)
          }
          if (action === 'add') {
            const input = args?.fact && typeof args.fact === 'object' && !Array.isArray(args.fact)
              ? { ...args.fact }
              : args?.fact
            if (args?.useCurrentScope === true && input && typeof input === 'object' && !Array.isArray(input)) {
              const explicit = input.scope && typeof input.scope === 'object' && !Array.isArray(input.scope)
                ? input.scope
                : {}
              input.scope = scopeWithCurrent(explicit, { requireProject: true })
            }
            const fact = registry.add(input)
            return `Stored candidate ${fact.factId} (rev ${fact.revision}, ${fact.type}/${fact.status}). ` +
              `${fact.evidenceRefs.length} evidence ref(s). Call hindsight_fact action="verify" factId="${fact.factId}" to run the validators.`
          }
          if (action === 'verify') {
            const result = await registry.promote(requireFactId(), {
              validators: createDefaultValidatorRegistry(),
              context: { cwd, headSha: factHeadSha(cwd) },
            })
            const gaps = coverageGaps().unimplemented.map((gap) => gap.type)
            return `${formatFactPromotion(result)}\n  unimplemented evidence types (can never promote): ${gaps.join(', ') || 'none'}`
          }
          if (action === 'stale') {
            const report = evaluateValidity(registry.snapshot(), { cwd, headSha: factHeadSha(cwd) })
            const applied = registry.applyValidity(report)
            return formatFactValidity(report, applied)
          }
          if (action === 'invalidate') {
            const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'manual-invalidation'
            const fact = registry.invalidate(requireFactId(), { reason })
            return `Invalidated ${fact.factId} (rev ${fact.revision}).`
          }
          if (action === 'supersede') {
            const oldId = requireFactId()
            const newId = String(args?.newFactId ?? '').trim()
            if (!newId) throw new Error('supersede requires newFactId')
            const result = registry.supersede(oldId, newId)
            return `Superseded ${oldId} → ${result.newFact.factId} (old rev ${result.oldFact.revision}).`
          }
          return `hindsight_fact: unknown action ${JSON.stringify(args?.action)}; use list|get|stats|prune|add|verify|stale|invalidate|supersede|seed.`
        } catch (error) {
          return `hindsight_fact failed: ${String(error?.message ?? error)}`
        }
      },
    })
  }
}

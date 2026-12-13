/**
 * Read-only dashboard data for the browser half.
 *
 * The browser cannot call `http://127.0.0.1:9077` directly because the local
 * daemon has no CORS headers. This module runs in the DSH host, reads the same
 * local-only target as the plugin, and returns a small, secret-free snapshot
 * that the same-origin `/api/hindsight-tuner/snapshot` route can serve.
 *
 * It deliberately does not expose the API token, the daemon environment or raw
 * provider errors. The route is for monitoring, not administration.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readSyncState, tunerState } from './config-file.js'
import { summarizeJournalInsights } from './diagnostics.js'
import { summarizeTunerJournal } from './log.js'
import { isLoopbackUrl } from './local-api.js'
import { redactSecrets, resolveRuntimeTarget } from './memory-lane.js'
import { requestHindsight } from './http-client.js'

const HEALTH_TIMEOUT_MS = 3000
const BANK_TIMEOUT_MS = 3500
// The conversation tab, the left overview and the right-sidebar pane all read
// this snapshot, and they can be mounted together. Each build fans out to ~10
// daemon reads, so a short TTL plus in-flight dedupe turns a three-panel burst
// into one daemon sweep. Five seconds is well below the client's refresh
// cadence, so the panel still reads as live.
const SNAPSHOT_CACHE_TTL_MS = 5000
const SNAPSHOT_CACHE_MAX = 32
const snapshotCache = new Map()
const snapshotInflight = new Map()
let snapshotGeneration = 0

function snapshotKey(cwd, sessionId) {
  return `${cwd}\u0000${typeof sessionId === 'string' ? sessionId : ''}`
}

function readSnapshotCache(key) {
  const hit = snapshotCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at >= SNAPSHOT_CACHE_TTL_MS) {
    snapshotCache.delete(key)
    return null
  }
  return hit.snapshot
}

function writeSnapshotCache(key, snapshot) {
  if (snapshotCache.size >= SNAPSHOT_CACHE_MAX) {
    snapshotCache.delete(snapshotCache.keys().next().value)
  }
  snapshotCache.set(key, { at: Date.now(), snapshot })
}

/**
 * Drop the dashboard's short-lived snapshot cache and de-dupe state.
 *
 * The route does not expose this; it exists for tests and for a host that wants
 * a forced rebuild after changing the memory config.
 */
export function clearDashboardCache() {
  snapshotCache.clear()
  snapshotInflight.clear()
  snapshotGeneration += 1
}

function safeCount(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null
}

function safeIso(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

function progressStage(operation) {
  const progress = operation?.progress
  if (!progress || typeof progress !== 'object') return null
  return typeof progress.stage === 'string' ? progress.stage : null
}

function countByStatus(body) {
  const raw = body?.operations_by_status
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rows = {}
  for (const [status, value] of Object.entries(raw)) {
    const count = safeCount(value)
    if (count !== null) rows[status] = count
  }
  return Object.keys(rows).length > 0 ? rows : null
}

function countMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rows = {}
  for (const [key, count] of Object.entries(value)) {
    const safe = safeCount(count)
    if (safe !== null) rows[key] = safe
  }
  return Object.keys(rows).length > 0 ? rows : null
}

function progressNumbers(operation) {
  const progress = operation?.progress
  if (!progress || typeof progress !== 'object') return { processed: null, total: null }
  return {
    processed: safeCount(progress.processed),
    total: safeCount(progress.total),
  }
}

function sessionRow(session) {
  if (!session || typeof session !== 'object') return null
  const lastTier = session.lastTier && typeof session.lastTier === 'object' ? session.lastTier : null
  const lastScenario = session.lastScenario && typeof session.lastScenario === 'object' ? session.lastScenario : null
  return {
    turns: safeCount(session.turns),
    snapshot: safeCount(session.snapshot),
    lastTokens: safeCount(session.last),
    maxTokens: safeCount(session.max),
    capped: safeCount(session.capped),
    dropped: safeCount(session.dropped),
    skipped: safeCount(session.skipped),
    trimmedTokens: safeCount(session.trimmedTokens),
    lastCapped: session.lastCapped === true,
    tier: typeof lastTier?.name === 'string' ? lastTier.name : null,
    scenario: typeof lastScenario?.scenario === 'string' ? lastScenario.scenario : null,
  }
}

function processRow(stats) {
  if (!stats || typeof stats !== 'object') return null
  return {
    activatedAt: Number.isFinite(stats.activatedAt) ? new Date(stats.activatedAt).toISOString() : null,
    preSteps: safeCount(stats.preSteps),
    prestepErrors: safeCount(stats.prestepErrors),
    turns: safeCount(stats.turns),
    capped: safeCount(stats.capped),
    savedTokens: safeCount(stats.savedTokens),
    reentered: safeCount(stats.reentered),
    lastTurnTokens: safeCount(stats.lastTurnTokens),
    maxTurnTokens: safeCount(stats.maxTurnTokens),
  }
}

async function readHealth(apiUrl) {
  if (!isLoopbackUrl(apiUrl)) {
    return { ok: false, error: 'local-only policy blocked the health read' }
  }
  const startedAt = Date.now()
  try {
    const response = await fetch(`${String(apiUrl).replace(/\/+$/, '')}/health`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - startedAt
    const body = await response.json().catch(() => null)
    return {
      ok: response.ok,
      status: response.status,
      latencyMs,
      database: typeof body?.database === 'string' ? body.database : null,
      error: response.ok ? null : `health returned HTTP ${response.status}`,
    }
  } catch (error) {
    const rawMessage = error?.name === 'TimeoutError'
      ? `timed out after ${HEALTH_TIMEOUT_MS}ms`
      : (error?.cause?.code ?? error?.message ?? String(error))
    const message = redactSecrets(String(rawMessage))
    return { ok: false, latencyMs: Date.now() - startedAt, error: message.slice(0, 200) }
  }
}

function readBackend(profileName) {
  const profile = typeof profileName === 'string' && /^[A-Za-z0-9._-]+$/.test(profileName)
    ? profileName
    : 'coding-agent'
  const path = join(homedir(), '.hindsight', 'profiles', `${profile}.env`)
  try {
    const values = {}
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const match = /^(HINDSIGHT_API_[A-Z0-9_]+)=(.*)$/.exec(line.trim())
      if (match) values[match[1]] = match[2].replace(/^['"]|['"]$/g, '')
    }
    return {
      profile,
      available: true,
      llmProvider: values.HINDSIGHT_API_LLM_PROVIDER ?? null,
      llmModel: values.HINDSIGHT_API_LLM_MODEL ?? null,
      embeddingsProvider: values.HINDSIGHT_API_EMBEDDINGS_PROVIDER ?? null,
      rerankerProvider: values.HINDSIGHT_API_RERANKER_PROVIDER ?? null,
      cpuOnly: values.HINDSIGHT_API_EMBEDDINGS_LOCAL_FORCE_CPU === '1'
        || values.HINDSIGHT_API_RERANKER_LOCAL_FORCE_CPU === '1',
    }
  } catch {
    return { profile, available: false }
  }
}

function pageChildren(node) {
  for (const field of ['children', 'nodes', 'pages']) {
    if (Array.isArray(node?.[field])) return node[field]
  }
  return []
}

function pageEntry(node) {
  return {
    id: typeof node.id === 'string' ? node.id : null,
    name: typeof node.name === 'string' ? node.name : '(unnamed)',
    description: typeof node.description === 'string' ? node.description : '',
    stale: node.is_stale === true,
    lastRefreshFailedAt: safeIso(node.last_refresh_failed_at),
  }
}

/**
 * Flatten the page tree and count real pages and folders.
 *
 * `/pages/tree` nests pages under folders, and the previous root-only mapping
 * counted one tree root as one page — a bank with a single folder reported
 * "1 page" no matter how many pages it held. Walking `children` at any depth
 * gives the panel true counts, while `rows` keeps the page-only shape it already
 * renders (a folder has no body to preview). A node with an explicit
 * `kind: 'folder'` is a folder; a container without a kind but with children is
 * treated as one too, so an unknown daemon version cannot hide nested pages.
 */
function collectPages(body) {
  const pages = { rows: [], count: 0, folders: 0, stale: 0 }
  const roots = Array.isArray(body?.roots)
    ? body.roots
    : (Array.isArray(body?.pages) ? body.pages : [])
  const walk = (nodes) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      const children = pageChildren(node)
      const kind = typeof node.kind === 'string'
        ? node.kind.toLowerCase()
        : (typeof node.type === 'string' ? node.type.toLowerCase() : '')
      if (kind === 'folder') {
        pages.folders += 1
      } else if (kind === 'page' || children.length === 0) {
        if (typeof node.id === 'string' || typeof node.name === 'string') {
          pages.count += 1
          const entry = pageEntry(node)
          if (entry.stale) pages.stale += 1
          pages.rows.push(entry)
        }
      } else {
        // A container without an explicit kind: count it as a folder rather than
        // presenting its frontmatter-less node as a previewable page.
        pages.folders += 1
      }
      walk(children)
    }
  }
  walk(roots)
  return pages
}

function operationRows(body) {
  const rows = Array.isArray(body?.operations) ? body.operations : []
  const active = new Set(['pending', 'processing', 'in_progress', 'queued'])
  return rows
    .map((operation) => {
      const progress = progressNumbers(operation)
      const createdAt = safeIso(operation?.created_at)
      const updatedAt = safeIso(operation?.updated_at)
      const createdMs = Date.parse(createdAt ?? '')
      const updatedMs = Date.parse(updatedAt ?? '')
      const durationMs = Number.isFinite(createdMs) && Number.isFinite(updatedMs) && updatedMs >= createdMs
        ? updatedMs - createdMs
        : null
      return {
        id: typeof operation?.id === 'string' ? operation.id : null,
        taskType: typeof operation?.task_type === 'string' ? operation.task_type : 'unknown',
        status: typeof operation?.status === 'string' ? operation.status : 'unknown',
        createdAt,
        updatedAt,
        durationMs,
        factsCommitted: safeCount(operation?.progress?.detail?.facts_committed),
        stage: progressStage(operation),
        processed: progress.processed,
        total: progress.total,
      }
    })
    .sort((left, right) => {
      const leftActive = active.has(left.status) ? 0 : 1
      const rightActive = active.has(right.status) ? 0 : 1
      if (leftActive !== rightActive) return leftActive - rightActive
      return (Date.parse(right.createdAt ?? '') || 0) - (Date.parse(left.createdAt ?? '') || 0)
    })
    .slice(0, 12)
}

const FAILURE_ROW_CAP = 100

function failureDetail(message) {
  const text = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : ''
  const timeout = text.match(/exceeded the (\d+)s wall-clock limit/)
  const stageMatch = text.match(/stage=([A-Za-z0-9_.]+)/)
  const stage = stageMatch
    ? (stageMatch[1].replace(/\.attempt$/, '').split('.').pop() || null)
    : null
  const seconds = timeout ? Number(timeout[1]) : null
  const safeText = redactSecrets(text)
  return {
    timeoutSeconds: Number.isFinite(seconds) ? seconds : null,
    stage,
    message: timeout ? null : (safeText.slice(0, 80) || null),
  }
}

function failureRows(body) {
  const rows = Array.isArray(body?.operations) ? body.operations : []
  return rows.slice(0, FAILURE_ROW_CAP).map((operation) => {
    const detail = failureDetail(operation?.error_message)
    return {
      id: typeof operation?.id === 'string' ? operation.id : null,
      taskType: typeof operation?.task_type === 'string' ? operation.task_type : 'unknown',
      updatedAt: safeIso(operation?.updated_at ?? operation?.created_at),
      timeoutSeconds: detail.timeoutSeconds,
      stage: detail.stage,
      message: detail.message,
    }
  })
}

/**
 * Aggregate recent documents by session and report true totals.
 *
 * `rows` stays capped because the activity card shows a handful of sessions
 * and the left overview searches within the same window. Totals are computed
 * before the slice: the old card derived both numbers from the visible rows,
 * so any bank with more sessions showed a full-looking list and an undercount.
 * `documents` uses the API's own `total` (the bounded document window is not
 * the bank), while `sessions` counts the distinct sessions inside that window.
 */
const SESSION_ROW_CAP = 24

function collectSessions(body) {
  const items = Array.isArray(body?.items) ? body.items : []
  const sessions = new Map()
  for (const document of items) {
    const metadata = document?.document_metadata && typeof document.document_metadata === 'object'
      ? document.document_metadata
      : {}
    const retainMetadata = document?.retain_params?.metadata && typeof document.retain_params.metadata === 'object'
      ? document.retain_params.metadata
      : {}
    const sessionId = typeof metadata.session_id === 'string'
      ? metadata.session_id
      : (typeof retainMetadata.session_id === 'string' ? retainMetadata.session_id : null)
    if (!sessionId) continue
    const current = sessions.get(sessionId) ?? { id: sessionId, documents: 0, memoryUnits: 0, lastAt: null }
    current.documents += 1
    current.memoryUnits += safeCount(document?.memory_unit_count) ?? 0
    const updatedAt = safeIso(document?.updated_at ?? document?.created_at)
    if (updatedAt && (!current.lastAt || Date.parse(updatedAt) > Date.parse(current.lastAt))) {
      current.lastAt = updatedAt
    }
    sessions.set(sessionId, current)
  }
  const rows = [...sessions.values()]
    .sort((left, right) => (Date.parse(right.lastAt ?? '') || 0) - (Date.parse(left.lastAt ?? '') || 0))
  return {
    rows: rows.slice(0, SESSION_ROW_CAP),
    totalSessions: rows.length,
    totalDocuments: safeCount(body?.total) ?? items.length,
  }
}

function sourceCounts(body) {
  const items = Array.isArray(body?.items) ? body.items : []
  const counts = new Map()
  for (const document of items) {
    const metadata = document?.document_metadata && typeof document.document_metadata === 'object'
      ? document.document_metadata
      : {}
    const retainMetadata = document?.retain_params?.metadata && typeof document.retain_params.metadata === 'object'
      ? document.retain_params.metadata
      : {}
    const source = typeof metadata.source === 'string'
      ? metadata.source
      : (typeof retainMetadata.source === 'string' ? retainMetadata.source : '')
    counts.set(source, (counts.get(source) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([source, count]) => ({ source: source || null, count }))
    .sort((left, right) => right.count - left.count || String(left.source ?? '').localeCompare(String(right.source ?? '')))
}

function documentRows(body) {
  const items = Array.isArray(body?.items) ? body.items : []
  return items.slice(0, 8).map((document) => {
    const metadata = document?.document_metadata && typeof document.document_metadata === 'object'
      ? document.document_metadata
      : {}
    const retain = document?.retain_params && typeof document.retain_params === 'object'
      ? document.retain_params
      : {}
    const retainMetadata = retain.metadata && typeof retain.metadata === 'object' ? retain.metadata : {}
    const source = typeof metadata.source === 'string'
      ? metadata.source
      : (typeof retainMetadata.source === 'string' ? retainMetadata.source : null)
    return {
      id: typeof document?.id === 'string' ? document.id : null,
      label: typeof document?.id === 'string' ? document.id.split(':').pop() : null,
      source,
      sessionId: typeof metadata.session_id === 'string'
        ? metadata.session_id
        : (typeof retainMetadata.session_id === 'string' ? retainMetadata.session_id : null),
      textLength: safeCount(document?.text_length),
      memoryUnits: safeCount(document?.memory_unit_count),
      createdAt: safeIso(document?.created_at),
      updatedAt: safeIso(document?.updated_at),
    }
  })
}

function growthRows(body) {
  const buckets = Array.isArray(body?.buckets) ? body.buckets : []
  return buckets.map((bucket) => {
    const world = safeCount(bucket?.world) ?? 0
    const experience = safeCount(bucket?.experience) ?? 0
    const observation = safeCount(bucket?.observation) ?? 0
    return {
      at: safeIso(bucket?.time),
      world,
      experience,
      observation,
      total: world + experience + observation,
    }
  })
}

function memoryRows(body) {
  const items = Array.isArray(body?.items) ? body.items : []
  return items.slice(0, 8).map((memory) => ({
    id: typeof memory?.id === 'string' ? memory.id : null,
    text: typeof memory?.text === 'string' ? memory.text.slice(0, 260) : '',
    factType: typeof memory?.fact_type === 'string' ? memory.fact_type : null,
    state: typeof memory?.state === 'string' ? memory.state : null,
    tags: Array.isArray(memory?.tags) ? memory.tags.filter((tag) => typeof tag === 'string').slice(0, 4) : [],
    updatedAt: safeIso(memory?.updated_at ?? memory?.date),
  }))
}

function entityRows(body) {
  const items = Array.isArray(body?.items) ? body.items : []
  return items.slice(0, 8).map((entity) => ({
    id: typeof entity?.id === 'string' ? entity.id : null,
    name: typeof entity?.canonical_name === 'string' ? entity.canonical_name : null,
    mentions: safeCount(entity?.mention_count) ?? 0,
    lastSeen: safeIso(entity?.last_seen),
  }))
}

function tagRows(body) {
  const items = Array.isArray(body?.items) ? body.items : []
  return items
    .filter((item) => typeof item?.tag === 'string')
    .map((item) => ({ tag: item.tag, count: safeCount(item.count) ?? 0 }))
    .slice(0, 20)
}

/**
 * Build the snapshot the panel renders.
 *
 * Every daemon request is independent and has its own short deadline, so a
 * stopped daemon degrades to `ok: false` instead of hanging the route.
 *
 * Builds for the same `cwd`+`sessionId` share a five-second cache and one
 * in-flight promise, so three mounted panels (or a double-mounted one) cannot
 * fan out three daemon sweeps. Pass `{ cache: false }` to force a rebuild —
 * tests use that together with `clearDashboardCache()`.
 *
 * @param {{ cwd?: string, sessionId?: string | null, settings?: object | null, runtime?: object | null, cache?: boolean }} options
 * @returns {Promise<object>} JSON-safe snapshot.
 */
export async function buildDashboardSnapshot(options = {}) {
  const { cwd = process.cwd(), sessionId = null, settings = null, runtime = null, cache = true } = options
  const useCache = cache !== false
  const key = snapshotKey(cwd, sessionId)
  if (useCache) {
    const hit = readSnapshotCache(key)
    if (hit) return hit
    const running = snapshotInflight.get(key)
    if (running) return running
  }
  const generation = snapshotGeneration
  const pending = buildDashboardSnapshotData({ cwd, sessionId, settings, runtime })
    .then((snapshot) => {
      // A build that started before clearDashboardCache() must not repopulate it.
      if (useCache && generation === snapshotGeneration) writeSnapshotCache(key, snapshot)
      return snapshot
    })
    .finally(() => {
      if (snapshotInflight.get(key) === pending) snapshotInflight.delete(key)
    })
  if (useCache) snapshotInflight.set(key, pending)
  return pending
}

async function buildDashboardSnapshotData({ cwd = process.cwd(), sessionId = null, settings = null, runtime = null } = {}) {
  const target = resolveRuntimeTarget(cwd)
  const { file, project, resolution, effective, server } = target
  const bankId = resolution.bank
  const generatedAt = new Date().toISOString()
  const configured = settings && typeof settings === 'object' ? settings : {}
  const backend = readBackend(effective.daemonProfile)

  if (server.disabled) {
    return {
      ok: false,
      generatedAt,
      error: 'Hindsight is disabled or this directory is opted out',
      bank: { id: bankId, project: project.name },
      server: { mode: server.mode, apiUrl: server.apiUrl, disabled: true },
    }
  }

  const globalBankId = typeof effective.globalBankId === 'string' ? effective.globalBankId.trim() : ''
  const requestBank = (targetBank, path) => requestHindsight({
    apiUrl: server.apiUrl,
    apiToken: server.token,
    bankId: targetBank,
    path,
    timeoutMs: BANK_TIMEOUT_MS,
  })
  const request = (path) => requestBank(bankId, path)
  const globalSameBank = globalBankId !== '' && globalBankId === bankId
  const globalStatsPromise = globalBankId && !globalSameBank
    ? requestBank(globalBankId, '/stats')
    : Promise.resolve(null)
  const globalMemoriesPromise = globalBankId && !globalSameBank
    ? requestBank(globalBankId, '/memories/list?limit=5')
    : Promise.resolve(null)

  const [health, stats, pages, operations, failures, documents, growth, heatmap, memories, entities, tags, globalStats, globalMemories] = await Promise.all([
    readHealth(server.apiUrl),
    request('/stats'),
    request('/pages/tree'),
    request('/operations?limit=20'),
    request('/operations?limit=100&status=failed'),
    request('/documents?limit=200'),
    request('/stats/memories-timeseries?period=7d'),
    request('/stats/memories-timeseries?period=90d'),
    request('/memories/list?limit=8'),
    request('/entities?limit=8'),
    request('/tags?limit=20'),
    globalStatsPromise,
    globalMemoriesPromise,
  ])

  const statsBody = stats.ok ? stats.data : null
  const pagesBody = pages.ok ? pages.data : null
  const operationsBody = operations.ok ? operations.data : null
  const failuresBody = failures.ok ? failures.data : null
  const documentsBody = documents.ok ? documents.data : null
  const growthBody = growth.ok ? growth.data : null
  const heatmapBody = heatmap.ok ? heatmap.data : null
  const memoriesBody = memories.ok ? memories.data : null
  const entitiesBody = entities.ok ? entities.data : null
  const tagsBody = tags.ok ? tags.data : null
  const globalStatsBody = globalSameBank ? statsBody : (globalStats?.ok ? globalStats.data : null)
  const globalMemoriesBody = globalSameBank ? memoriesBody : (globalMemories?.ok ? globalMemories.data : null)
  const pagesData = collectPages(pagesBody)
  const pageList = pagesData.rows
  const operationList = operationRows(operationsBody)
  const operationDurations = operationList
    .filter((operation) => operation.status === 'completed' && typeof operation.durationMs === 'number')
    .map((operation) => operation.durationMs)
  const averageOperationDurationMs = operationDurations.length > 0
    ? Math.round(operationDurations.reduce((sum, value) => sum + value, 0) / operationDurations.length)
    : null
  const documentList = documentRows(documentsBody)
  const sessionsData = collectSessions(documentsBody)
  const growthList = growthRows(growthBody)
  const heatmapList = growthRows(heatmapBody)
  const memoryList = memoryRows(memoriesBody)
  const entityList = entityRows(entitiesBody)
  const tagList = tagRows(tagsBody)
  const activity = summarizeTunerJournal({ windowHours: 24, bank: bankId })
  // Counts and labels only: the hierarchy view's own counters, so the panel can
  // show whether the opt-in policy ran and whether any fact reached the model.
  const insights = summarizeJournalInsights({ windowHours: 24, bank: bankId })
  const state = tunerState()
  const syncState = readSyncState()
  const sync = syncState.banks?.[bankId] ?? null
  const recallOptions = effective.recallOptions && typeof effective.recallOptions === 'object'
    ? effective.recallOptions
    : {}
  const configuredTiers = configured.budgetTiers && typeof configured.budgetTiers === 'object'
    ? configured.budgetTiers
    : null
  const effectiveTiers = effective.budgetTiers && typeof effective.budgetTiers === 'object'
    ? effective.budgetTiers
    : null
  // Which layer owns each field decides its precedence, and the injection card
  // has to agree with the lane the host actually runs:
  //  - autoInject / injectTimeoutMs / recallOptions.max_tokens / observationScopes
  //    are resolved by memory-lane as `effective ?? settings`, so the file wins
  //    over the tuner settings.
  //  - maxInjectTokens / budgetPolicy / budgetTiers are governor settings; the
  //    lane never reads them from the Hindsight config file, so settings stay
  //    authoritative.
  // The old card preferred `configured` for the first group, which is why it
  // could claim "pages" while the lane injected "recall".
  const injectionSource = {
    autoInject: effective.autoInject ?? configured.autoInject ?? null,
    maxInjectTokens: safeCount(configured.maxInjectTokens ?? effective.maxInjectTokens),
    budgetPolicy: configured.budgetPolicy ?? effective.budgetPolicy ?? null,
    budgetTiers: configuredTiers ?? effectiveTiers,
    injectTimeoutMs: safeCount(effective.injectTimeoutMs ?? configured.injectTimeoutMs),
    recallMaxTokens: safeCount(recallOptions.max_tokens ?? configured.recallMaxTokens),
    observationScopes: effective.observationScopes ?? configured.observationScopes ?? null,
  }
  const operationsByStatus = countByStatus(statsBody)
  const factTypes = countMap(statsBody?.nodes_by_fact_type)
  const linkTypes = countMap(statsBody?.links_by_link_type)
  const runtimeSession = sessionRow(runtime?.session)
  const runtimeProcess = processRow(runtime?.process)

  return {
    ok: true,
    generatedAt,
    sessionId: typeof sessionId === 'string' ? sessionId : null,
    configPath: file.path,
    server: {
      mode: server.mode,
      apiUrl: server.apiUrl,
      disabled: false,
      tokenSet: server.tokenSet === true,
      health,
    },
    backend,
    bank: {
      id: bankId,
      project: project.name,
      source: resolution.source ?? null,
      exists: stats.ok || health.ok,
      nodes: safeCount(statsBody?.total_nodes),
      observations: safeCount(statsBody?.total_observations),
      documents: safeCount(statsBody?.total_documents),
      pendingConsolidation: safeCount(statsBody?.pending_consolidation),
      pendingOperations: safeCount(statsBody?.pending_operations),
      failedOperations: safeCount(statsBody?.failed_operations),
      operationsByStatus,
      factTypes,
      linkTypes,
      totalLinks: safeCount(statsBody?.total_links),
      failedConsolidation: safeCount(statsBody?.failed_consolidation),
      pausedMentalModels: safeCount(statsBody?.paused_mental_models),
      lastMemoryWriteAt: safeIso(statsBody?.last_memory_write_at),
      lastConsolidatedAt: safeIso(statsBody?.last_consolidated_at),
      error: stats.ok ? null : (stats.error ?? 'stats unavailable'),
    },
    globalBank: {
      configured: globalBankId !== '',
      id: globalBankId || null,
      recall: globalBankId !== '' && !globalSameBank && effective.globalBankRecall !== false,
      sharedWithProject: globalSameBank,
      ok: globalStatsBody !== null,
      nodes: safeCount(globalStatsBody?.total_nodes),
      observations: safeCount(globalStatsBody?.total_observations),
      lastMemoryWriteAt: safeIso(globalStatsBody?.last_memory_write_at),
      rows: globalSameBank ? memoryList.slice(0, 3) : memoryRows(globalMemoriesBody).slice(0, 3),
      error: globalBankId === ''
        ? null
        : (globalSameBank
            ? (stats.ok ? null : (stats.error ?? 'stats unavailable'))
            : (globalStats?.ok ? null : (globalStats?.error ?? 'global bank unavailable'))),
    },
    retrieval: {
      hierarchy: {
        turns: insights.retrieval?.hierarchy?.turns ?? 0,
        views: insights.retrieval?.hierarchy?.views ?? 0,
        hits: insights.retrieval?.hierarchy?.hits ?? 0,
        attached: insights.retrieval?.hierarchy?.attached ?? 0,
        unattached: insights.retrieval?.hierarchy?.unattached ?? 0,
        evidenceKept: insights.retrieval?.hierarchy?.evidenceKept ?? 0,
        evidenceDropped: insights.retrieval?.hierarchy?.evidenceDropped ?? 0,
      },
    },
    injection: {
      autoInject: injectionSource.autoInject,
      maxInjectTokens: injectionSource.maxInjectTokens,
      budgetPolicy: injectionSource.budgetPolicy,
      budgetTiers: injectionSource.budgetTiers,
      injectTimeoutMs: injectionSource.injectTimeoutMs,
      recallMaxTokens: injectionSource.recallMaxTokens,
      observationScopes: injectionSource.observationScopes,
      history: {
        windowHours: activity.windowHours,
        injected: activity.builtin?.injected ?? 0,
        pagesOk: activity.builtin?.pagesOk ?? 0,
        recallOk: activity.builtin?.recallOk ?? 0,
        retainOk: activity.builtin?.retainOk ?? 0,
        errors: activity.builtin?.errors ?? 0,
        capped: activity.capped ?? 0,
        skipped: activity.skipped ?? 0,
        savedTokens: activity.totalSaved ?? 0,
        lastInject: activity.builtin?.lastInject
          ? {
              at: safeIso(activity.builtin.lastInject.ts ?? null),
              chars: safeCount(activity.builtin.lastInject.chars),
            }
          : null,
        lastSuccess: activity.builtin?.lastSuccess
          ? {
              at: safeIso(activity.builtin.lastSuccess.ts ?? null),
              event: activity.builtin.lastSuccess.event ?? null,
            }
          : null,
        lastFailure: activity.builtin?.lastFailure
          ? {
              at: safeIso(activity.builtin.lastFailure.ts ?? null),
              event: activity.builtin.lastFailure.event ?? null,
              status: safeCount(activity.builtin.lastFailure.status),
              error: typeof activity.builtin.lastFailure.error === 'string'
                ? redactSecrets(activity.builtin.lastFailure.error).slice(0, 240)
                : null,
            }
          : null,
      },
    },
    runtime: runtimeSession || runtimeProcess
      ? { session: runtimeSession, process: runtimeProcess }
      : null,
    tuner: {
      autoTune: state.autoTune,
      applied: Array.isArray(state.applied) ? state.applied : [],
      updatedAt: safeIso(state.updatedAt),
    },
    sync: sync
      ? {
          lastGitSha: typeof sync.lastGitSha === 'string' ? sync.lastGitSha : null,
          lastSurveyAt: safeIso(sync.lastSurveyAt),
          commitsSinceSurvey: safeCount(sync.commitsSinceSurvey),
          updatedAt: safeIso(sync.updatedAt),
        }
      : null,
    pages: {
      ok: pages.ok,
      count: pagesData.count,
      folderCount: pagesData.folders,
      freshCount: pagesData.count - pagesData.stale,
      staleCount: pagesData.stale,
      rows: pageList,
      error: pages.ok ? null : (pages.error ?? 'pages unavailable'),
    },
    operations: {
      ok: operations.ok,
      rows: operationList,
      averageDurationMs: averageOperationDurationMs,
      durationSamples: operationDurations.length,
      error: operations.ok ? null : (operations.error ?? 'operations unavailable'),
      failures: {
        ok: failures.ok,
        total: safeCount(failuresBody?.total),
        rows: failureRows(failuresBody),
        error: failures.ok ? null : (failures.error ?? 'failed operations unavailable'),
      },
    },
    documents: {
      ok: documents.ok,
      rows: documentList,
      sources: sourceCounts(documentsBody),
      sessions: sessionsData.rows,
      totals: {
        sessions: sessionsData.totalSessions,
        documents: sessionsData.totalDocuments,
      },
      error: documents.ok ? null : (documents.error ?? 'documents unavailable'),
    },
    growth: {
      ok: growth.ok,
      period: typeof growthBody?.period === 'string' ? growthBody.period : '7d',
      rows: growthList,
      error: growth.ok ? null : (growth.error ?? 'growth unavailable'),
      heatmap: {
        ok: heatmap.ok,
        period: typeof heatmapBody?.period === 'string' ? heatmapBody.period : '90d',
        rows: heatmapList,
        error: heatmap.ok ? null : (heatmap.error ?? 'heatmap unavailable'),
      },
    },
    memories: {
      ok: memories.ok,
      total: safeCount(memoriesBody?.total),
      rows: memoryList,
      error: memories.ok ? null : (memories.error ?? 'memories unavailable'),
    },
    entities: {
      ok: entities.ok,
      total: safeCount(entitiesBody?.total),
      rows: entityList,
      error: entities.ok ? null : (entities.error ?? 'entities unavailable'),
    },
    tags: {
      ok: tags.ok,
      total: safeCount(tagsBody?.total),
      rows: tagList,
      error: tags.ok ? null : (tags.error ?? 'tags unavailable'),
    },
  }
}

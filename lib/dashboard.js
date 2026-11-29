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

import { readSyncState, tunerState } from './config-file.js'
import { summarizeTunerJournal } from './log.js'
import { isLoopbackUrl } from './local-api.js'
import { resolveRuntimeTarget } from './memory-lane.js'
import { requestHindsight } from './http-client.js'

const HEALTH_TIMEOUT_MS = 3000
const BANK_TIMEOUT_MS = 3500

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
    const message = error?.name === 'TimeoutError'
      ? `timed out after ${HEALTH_TIMEOUT_MS}ms`
      : (error?.cause?.code ?? error?.message ?? String(error))
    return { ok: false, latencyMs: Date.now() - startedAt, error: message.slice(0, 200) }
  }
}

function pageRows(body) {
  const roots = Array.isArray(body?.roots) ? body.roots : []
  return roots
    .filter((row) => row && typeof row === 'object')
    .map((row) => ({
      id: typeof row.id === 'string' ? row.id : null,
      name: typeof row.name === 'string' ? row.name : '(unnamed)',
      description: typeof row.description === 'string' ? row.description : '',
      stale: row.is_stale === true,
      lastRefreshFailedAt: safeIso(row.last_refresh_failed_at),
    }))
}

function operationRows(body) {
  const rows = Array.isArray(body?.operations) ? body.operations : []
  return rows.slice(0, 12).map((operation) => ({
    id: typeof operation?.id === 'string' ? operation.id : null,
    taskType: typeof operation?.task_type === 'string' ? operation.task_type : 'unknown',
    status: typeof operation?.status === 'string' ? operation.status : 'unknown',
    createdAt: safeIso(operation?.created_at),
    stage: progressStage(operation),
  }))
}

/**
 * Build the snapshot the panel renders.
 *
 * Every daemon request is independent and has its own short deadline, so a
 * stopped daemon degrades to `ok: false` instead of hanging the route.
 *
 * @param {{ cwd?: string, sessionId?: string | null }} options
 * @returns {Promise<object>} JSON-safe snapshot.
 */
export async function buildDashboardSnapshot({ cwd = process.cwd(), sessionId = null } = {}) {
  const target = resolveRuntimeTarget(cwd)
  const { file, project, resolution, effective, server } = target
  const bankId = resolution.bank
  const generatedAt = new Date().toISOString()

  if (server.disabled) {
    return {
      ok: false,
      generatedAt,
      error: 'Hindsight is disabled or this directory is opted out',
      bank: { id: bankId, project: project.name },
      server: { mode: server.mode, apiUrl: server.apiUrl, disabled: true },
    }
  }

  const request = (path) => requestHindsight({
    apiUrl: server.apiUrl,
    apiToken: server.token,
    bankId,
    path,
    timeoutMs: BANK_TIMEOUT_MS,
  })

  const [health, stats, pages, operations] = await Promise.all([
    readHealth(server.apiUrl),
    request('/stats'),
    request('/pages/tree'),
    request('/operations?limit=20'),
  ])

  const statsBody = stats.ok ? stats.data : null
  const pagesBody = pages.ok ? pages.data : null
  const operationsBody = operations.ok ? operations.data : null
  const pageList = pageRows(pagesBody)
  const operationList = operationRows(operationsBody)
  const activity = summarizeTunerJournal({ windowHours: 24 })
  const state = tunerState()
  const syncState = readSyncState()
  const sync = syncState.banks?.[bankId] ?? null
  const recallOptions = effective.recallOptions && typeof effective.recallOptions === 'object'
    ? effective.recallOptions
    : {}
  const budgetTiers = effective.budgetTiers && typeof effective.budgetTiers === 'object'
    ? effective.budgetTiers
    : null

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
      lastConsolidatedAt: safeIso(statsBody?.last_consolidated_at),
      error: stats.ok ? null : (stats.error ?? 'stats unavailable'),
    },
    injection: {
      autoInject: effective.autoInject ?? null,
      maxInjectTokens: safeCount(effective.maxInjectTokens),
      budgetPolicy: effective.budgetPolicy ?? null,
      budgetTiers,
      injectTimeoutMs: safeCount(effective.injectTimeoutMs),
      recallMaxTokens: safeCount(recallOptions.max_tokens),
      observationScopes: effective.observationScopes ?? null,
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
              event: activity.builtin.lastInject.event ?? null,
              tokens: safeCount(activity.builtin.lastInject.tokens),
            }
          : null,
        lastFailure: activity.builtin?.lastFailure
          ? {
              at: safeIso(activity.builtin.lastFailure.ts ?? null),
              event: activity.builtin.lastFailure.event ?? null,
              error: typeof activity.builtin.lastFailure.error === 'string'
                ? activity.builtin.lastFailure.error.slice(0, 240)
                : null,
            }
          : null,
      },
    },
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
      count: pageList.length,
      rows: pageList,
      error: pages.ok ? null : (pages.error ?? 'pages unavailable'),
    },
    operations: {
      ok: operations.ok,
      rows: operationList,
      error: operations.ok ? null : (operations.error ?? 'operations unavailable'),
    },
  }
}

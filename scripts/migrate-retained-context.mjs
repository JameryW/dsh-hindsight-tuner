#!/usr/bin/env node
/**
 * Apply a reviewed `retained-context-backup.json` clean-candidate migration.
 *
 * Destructive (delete + re-retain) and therefore explicit: requires --apply and
 * --confirm <bank id>. A document whose current content differs from the backup
 * is refused; a failed clean retain attempts to restore the original document
 * from the backup and reports whether recovery succeeded.
 *
 *   node scripts/migrate-retained-context.mjs --backup <backup.json> --bank <id> --confirm <id> [--apply] [--doc <id>] [--limit N] [--json]
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requestHindsight } from '../lib/http-client.js'
import { resolveRuntimeTarget } from '../lib/memory-lane.js'

export const MIGRATE_VERSION = 'dsh-hindsight-tuner/retained-migration@1'
const USAGE = `Usage: node scripts/migrate-retained-context.mjs --backup <file> --bank <id> --confirm <id> [options]

  --backup <file>  retained-context-backup.json written by audit-retained-context.mjs
  --bank <id>      target Hindsight bank id
  --confirm <id>   must equal --bank; explicit confirmation for destructive delete + re-retain
  --apply          actually migrate; without it this only prints the pending candidates
  --doc <id>       restrict to one clean-candidate document id
  --limit <n>      restrict to the first N clean-candidates
  --json           print the machine-readable result
  -h, --help       show this help`

export function parseArgs(argv = []) {
  const args = { backup: '', bank: '', confirm: '', apply: false, doc: '', limit: 0, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index])
    const eq = raw.indexOf('=')
    const name = eq > 0 ? raw.slice(0, eq) : raw
    if (name === '--apply') {
      args.apply = true
      continue
    }
    if (name === '--json') {
      args.json = true
      continue
    }
    if (name === '--help' || name === '-h') {
      args.help = true
      continue
    }
    if (!['--backup', '--bank', '--confirm', '--doc', '--limit'].includes(name)) throw new Error(`unknown argument: ${name}`)
    const value = eq > 0 ? raw.slice(eq + 1) : argv[++index]
    if (value === undefined || String(value).trim() === '') throw new Error(`${name} requires a value`)
    if (name === '--backup') args.backup = String(value)
    else if (name === '--bank') args.bank = String(value)
    else if (name === '--confirm') args.confirm = String(value)
    else if (name === '--doc') args.doc = String(value)
    else {
      const limit = Number(value)
      if (!Number.isFinite(limit) || limit < 1) throw new Error('--limit must be a positive number')
      args.limit = Math.trunc(limit)
    }
  }
  return args
}

function stringMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Build the retain item for one audited clean-candidate backup entry. */
export function buildRetainItem(entry) {
  const original = entry?.original ?? {}
  const analysis = entry?.analysis ?? {}
  if (!entry?.id || analysis.action !== 'clean-candidate' || typeof entry.cleanedText !== 'string' || !entry.cleanedText.trim()) {
    throw new Error(`document ${entry?.id ?? '?'} is not a clean-candidate backup entry`)
  }
  const params = original.retain_params && typeof original.retain_params === 'object' ? original.retain_params : {}
  const context = typeof params.context === 'string' ? params.context : undefined
  const metadata = stringMetadata(params.metadata) ?? stringMetadata(original.document_metadata)
  const tags = Array.isArray(original.tags) ? original.tags.filter((tag) => typeof tag === 'string') : undefined
  const scopes = params.observation_scopes ?? original.observation_scopes
  const timestamp = params.event_date ?? original.updated_at ?? original.created_at ?? undefined
  return {
    content: entry.cleanedText,
    document_id: String(entry.id),
    ...(timestamp ? { timestamp } : {}),
    ...(context ? { context } : {}),
    ...(metadata ? { metadata } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(scopes !== undefined && scopes !== null ? { observation_scopes: scopes } : {}),
    strategy: typeof params.strategy === 'string' && params.strategy ? params.strategy : 'conversation',
  }
}

export function pendingCandidates(backup, { doc = '', limit = 0 } = {}) {
  const docs = Array.isArray(backup?.documents) ? backup.documents : []
  let candidates = docs.filter((entry) => entry?.analysis?.action === 'clean-candidate')
  if (doc) candidates = candidates.filter((entry) => entry.id === doc)
  if (limit > 0) candidates = candidates.slice(0, limit)
  return candidates
}

/** Manual-review entries are never migrated automatically; show them explicitly. */
export function manualReviewEntries(backup) {
  const docs = Array.isArray(backup?.documents) ? backup.documents : []
  return docs
    .filter((entry) => entry?.analysis?.action === 'manual-review')
    .map((entry) => ({
      id: entry.id,
      reason: entry.analysis?.emptyUser
        ? 'User segment is empty after cleaning'
        : 'User segment still contains residual harness text after cleaning',
      emptyUser: entry.analysis?.emptyUser === true,
    }))
}

/**
 * Migrate clean-candidates from a backup into a target bank.
 * Used by the CLI and by the hermetic regression test with a local mock server.
 */
export async function migrateRetainedDocuments({
  apiUrl,
  apiToken,
  bankId,
  backup,
  doc = '',
  limit = 0,
  timeoutMs = 180_000,
  onProgress = null,
}) {
  const candidates = pendingCandidates(backup, { doc, limit })
  const results = []
  for (const entry of candidates) {
    const id = String(entry.id)
    const report = { id, status: 'failed', deleted: false, restored: false, error: null }
    try {
      const before = await requestHindsight({
        apiUrl,
        apiToken,
        bankId,
        path: `/documents/${encodeURIComponent(id)}`,
        timeoutMs: 15_000,
        retry: false,
      })
      if (!before.ok || typeof before.data?.original_text !== 'string') {
        throw new Error(`cannot read current document (${before.status} ${before.error ?? 'missing body'})`)
      }
      if (before.data.original_text === entry.cleanedText) {
        // Re-running after a partial pass (or after a later cleaner revision)
        // must not delete an already-migrated document or count it as a failure.
        report.status = 'already-clean'
        report.alreadyClean = true
        results.push(report)
        if (typeof onProgress === 'function') onProgress(report)
        continue
      }
      if (before.data.original_text !== entry.original?.original_text) {
        throw new Error('current document text differs from backup; refusing to overwrite')
      }
      if (
        entry.original?.content_hash
        && before.data.content_hash
        && entry.original.content_hash !== before.data.content_hash
      ) {
        throw new Error('current document hash differs from backup; refusing to overwrite')
      }
      const deletion = await requestHindsight({
        apiUrl,
        apiToken,
        bankId,
        path: `/documents/${encodeURIComponent(id)}`,
        method: 'DELETE',
        timeoutMs: 30_000,
        retry: false,
      })
      if (!deletion.ok) throw new Error(`delete failed (${deletion.status} ${deletion.error ?? ''})`)
      report.deleted = true
      const cleanItem = buildRetainItem(entry)
      const retained = await requestHindsight({
        apiUrl,
        apiToken,
        bankId,
        path: '/memories',
        method: 'POST',
        body: { items: [cleanItem], async: false },
        timeoutMs,
        retry: false,
      })
      if (!retained.ok) {
        const error = `clean retain failed (${retained.status} ${retained.error ?? ''})`
        // Best-effort rollback: put the original text back so a failed migration
        // does not lose the document. The polluted version is preferable to loss.
        const restoreItem = {
          ...buildRetainItem({ ...entry, cleanedText: entry.original.original_text }),
          content: entry.original.original_text,
        }
        const restored = await requestHindsight({
          apiUrl,
          apiToken,
          bankId,
          path: '/memories',
          method: 'POST',
          body: { items: [restoreItem], async: false },
          timeoutMs,
          retry: false,
        })
        report.restored = restored.ok === true
        throw new Error(error)
      }
      const after = await requestHindsight({
        apiUrl,
        apiToken,
        bankId,
        path: `/documents/${encodeURIComponent(id)}`,
        timeoutMs: 15_000,
        retry: false,
      })
      if (!after.ok || after.data?.original_text !== entry.cleanedText) {
        throw new Error('retain returned ok but the stored document text does not match the clean candidate')
      }
      report.status = 'migrated'
    } catch (error) {
      report.error = String(error?.message ?? error)
    }
    results.push(report)
    if (typeof onProgress === 'function') onProgress(report)
  }
  return {
    version: MIGRATE_VERSION,
    bank: bankId,
    backupBank: backup?.bank ?? null,
    requested: candidates.length,
    migrated: results.filter((row) => row.status === 'migrated').length,
    alreadyClean: results.filter((row) => row.status === 'already-clean').length,
    failed: results.filter((row) => row.status !== 'migrated' && row.status !== 'already-clean').length,
    results,
  }
}

async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`retained-migrate: ${error.message}\n${USAGE}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!args.backup || !args.bank) {
    process.stderr.write(`retained-migrate: --backup and --bank are required\n${USAGE}\n`)
    return 2
  }
  if (args.apply && args.confirm !== args.bank) {
    process.stderr.write('retained-migrate: --apply requires --confirm <bank> equal to --bank\n')
    return 2
  }
  let backup
  try {
    backup = JSON.parse(readFileSync(resolve(args.backup), 'utf8'))
  } catch (error) {
    process.stderr.write(`retained-migrate: cannot read backup: ${error.message}\n`)
    return 1
  }
  const candidates = pendingCandidates(backup, { doc: args.doc, limit: args.limit })
  const manualReview = manualReviewEntries(backup)
  if (!args.apply) {
    const preview = {
      version: MIGRATE_VERSION,
      mode: 'dry-run',
      bank: args.bank,
      backupBank: backup?.bank ?? null,
      requested: candidates.length,
      manualReview,
      documents: candidates.map((entry) => ({
        id: entry.id,
        removedChars: entry.analysis?.removedChars ?? 0,
        markers: entry.analysis?.detectedMarkers ?? [],
      })),
      note: `pass --apply --confirm ${args.bank} to delete each old document and re-retain its clean candidate`,
    }
    if (args.json) process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`)
    else {
      process.stdout.write(`mode dry-run · target ${args.bank} · backup bank ${backup?.bank ?? '?'} · ${candidates.length} clean candidate(s)\n`)
      for (const row of preview.documents) process.stdout.write(`  ${row.id}  removed ${row.removedChars} chars ${JSON.stringify(row.markers)}\n`)
      if (manualReview.length > 0) {
        process.stdout.write(`manual review (excluded from migration) · ${manualReview.length}\n`)
        for (const row of manualReview) process.stdout.write(`  ${row.id}  ${row.reason}\n`)
      }
      process.stdout.write(`${preview.note}\n`)
    }
    return 0
  }
  let target
  try {
    target = resolveRuntimeTarget(process.cwd())
  } catch (error) {
    process.stderr.write(`retained-migrate: cannot resolve local Hindsight: ${error.message}\n`)
    return 1
  }
  const result = await migrateRetainedDocuments({
    apiUrl: target.server.apiUrl,
    apiToken: target.server.token,
    bankId: args.bank,
    backup,
    doc: args.doc,
    limit: args.limit,
    onProgress: args.json ? null : (row) => {
      process.stdout.write(`${row.status.padEnd(8)} ${row.id}${row.restored ? ' (original restored)' : ''}${row.error ? ` — ${row.error}` : ''}\n`)
    },
  })
  result.manualReview = manualReview
  if (args.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else process.stdout.write(`migrated ${result.migrated}/${result.requested} · already clean ${result.alreadyClean} · failed ${result.failed} · bank ${result.bank}\n`)
  return result.failed > 0 ? 1 : 0
}

const invokedDirectly = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  process.exitCode = await main()
}

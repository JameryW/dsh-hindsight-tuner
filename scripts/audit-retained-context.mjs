#!/usr/bin/env node
/**
 * Dry-run audit of session documents retained before v0.226.0 filtered harness
 * context. It reads the bank, writes a local backup + clean-candidate plan,
 * and never mutates Hindsight.
 *
 *   node scripts/audit-retained-context.mjs --out-dir ./retained-audit
 *   node scripts/audit-retained-context.mjs --out-dir ./retained-audit --bank coding-agent::dsh --json
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requestHindsight } from '../lib/http-client.js'
import { resolveRuntimeTarget } from '../lib/memory-lane.js'
import {
  analyzeRetainedDocument,
  isRetainedSessionDocument,
  summarizeRetainedContext,
} from '../lib/retained-context.js'

export const AUDIT_VERSION = 'dsh-hindsight-tuner/retained-context-audit@1'
const USAGE = `Usage: node scripts/audit-retained-context.mjs --out-dir <dir> [options]

  --out-dir <dir>  write retained-context-backup.json + retained-context-plan.json here
  --bank <id>      bank id (default: resolved for cwd)
  --max-docs <n>   maximum documents to scan (default 1000)
  --json           print the summary as one JSON object
  -h, --help       show this help

Read-only against Hindsight. Existing backup files are never overwritten.`

export function parseArgs(argv = []) {
  const args = { outDir: '', bank: '', maxDocs: 1000, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index])
    const eq = raw.indexOf('=')
    const name = eq > 0 ? raw.slice(0, eq) : raw
    if (name === '--json') {
      args.json = true
      continue
    }
    if (name === '--help' || name === '-h') {
      args.help = true
      continue
    }
    if (!['--out-dir', '--bank', '--max-docs'].includes(name)) throw new Error(`unknown argument: ${name}`)
    const value = eq > 0 ? raw.slice(eq + 1) : argv[++index]
    if (value === undefined || String(value).trim() === '') throw new Error(`${name} requires a value`)
    if (name === '--out-dir') args.outDir = String(value)
    else if (name === '--bank') args.bank = String(value)
    else {
      const max = Number(value)
      if (!Number.isFinite(max) || max < 1) throw new Error('--max-docs must be a positive number')
      args.maxDocs = Math.trunc(max)
    }
  }
  return args
}

async function listDocuments({ apiUrl, apiToken, tokenProvider, bankId, maxDocs }) {
  const items = []
  let total = Infinity
  for (let offset = 0; items.length < Math.min(maxDocs, total || maxDocs);) {
    const limit = Math.min(100, maxDocs - items.length)
    const res = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: `/documents?limit=${limit}&offset=${offset}`,
      timeoutMs: 15_000,
      retry: false,
    })
    if (!res.ok) throw new Error(`list documents failed (${res.status}): ${res.error}`)
    const page = Array.isArray(res.data?.items)
      ? res.data.items
      : Array.isArray(res.data?.documents) ? res.data.documents : []
    const reportedTotal = Number(res.data?.total)
    if (Number.isFinite(reportedTotal)) total = reportedTotal
    if (page.length === 0) break
    items.push(...page)
    offset += page.length
    if (items.length >= total) break
  }
  return items.slice(0, maxDocs)
}

export async function auditRetainedContext({
  cwd = process.cwd(),
  outDir,
  bank = '',
  maxDocs = 1000,
  now = new Date(),
} = {}) {
  if (!outDir || !String(outDir).trim()) throw new Error('--out-dir is required')
  const target = resolveRuntimeTarget(cwd)
  const bankId = String(bank || target.resolution.bank)
  const apiUrl = target.server.apiUrl
  const apiToken = target.server.token
  const tokenProvider = undefined
  const listed = await listDocuments({ apiUrl, apiToken, tokenProvider, bankId, maxDocs })
  const rows = []
  const backupDocuments = []
  for (const item of listed) {
    const id = String(item?.id ?? '')
    if (!isRetainedSessionDocument(id)) continue
    const detail = await requestHindsight({
      apiUrl,
      apiToken,
      tokenProvider,
      bankId,
      path: `/documents/${encodeURIComponent(id)}`,
      timeoutMs: 15_000,
      retry: false,
    })
    if (!detail.ok || typeof detail.data?.original_text !== 'string') {
      rows.push({ id, applicable: true, affected: false, action: 'unreadable', error: detail.error ?? null })
      continue
    }
    const analysis = analyzeRetainedDocument(id, detail.data.original_text)
    const { cleanedText, ...meta } = analysis
    rows.push(meta)
    if (analysis.affected) {
      backupDocuments.push({
        id,
        original: detail.data,
        analysis: meta,
        cleanedText,
      })
    }
  }

  const summary = summarizeRetainedContext(rows)
  const plan = {
    version: AUDIT_VERSION,
    generatedAt: now.toISOString(),
    bank: bankId,
    apiUrl,
    mode: 'dry-run',
    summary,
    documents: rows.filter((row) => row.affected),
  }
  const backup = {
    version: AUDIT_VERSION,
    generatedAt: now.toISOString(),
    bank: bankId,
    mode: 'backup-only',
    documents: backupDocuments,
  }
  const dir = resolve(cwd, outDir)
  const backupPath = join(dir, 'retained-context-backup.json')
  const planPath = join(dir, 'retained-context-plan.json')
  if (existsSync(backupPath) || existsSync(planPath)) {
    throw new Error(`audit output already exists in ${dir}; choose a new --out-dir`)
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(backupPath, `${JSON.stringify(backup, null, 2)}\n`, 'utf8')
  writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  return { summary, plan, backup, backupPath, planPath, bank: bankId }
}

async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`retained-audit: ${error.message}\n${USAGE}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!args.outDir) {
    process.stderr.write(`retained-audit: --out-dir is required\n${USAGE}\n`)
    return 2
  }
  try {
    const result = await auditRetainedContext({
      cwd: process.cwd(),
      outDir: args.outDir,
      bank: args.bank,
      maxDocs: args.maxDocs,
    })
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ bank: result.bank, summary: result.summary, backupPath: result.backupPath, planPath: result.planPath }, null, 2)}\n`)
    } else {
      const s = result.summary
      process.stdout.write([
        `bank               ${result.bank}`,
        `documents scanned  ${s.scanned} (retained session docs ${s.sessionDocuments})`,
        `affected           ${s.affected} (clean candidates ${s.cleanCandidates}, manual review ${s.manualReview})`,
        `unchanged          ${s.unchanged}${s.noUserTurn ? ` · no-user turns ${s.noUserTurn}` : ''}${s.unparsed ? ` · unparsed ${s.unparsed}` : ''}`,
        `markers            ${JSON.stringify(s.markerCounts)}`,
        `removed chars      ${s.removedChars}`,
        `backup             ${result.backupPath}`,
        `plan               ${result.planPath}`,
        'mode               dry-run · Hindsight was not modified',
      ].join('\n') + '\n')
    }
    return 0
  } catch (error) {
    process.stderr.write(`retained-audit: ${error.message}\n`)
    return 1
  }
}

const invokedDirectly = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  process.exitCode = await main()
}

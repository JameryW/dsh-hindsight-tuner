#!/usr/bin/env node
/**
 * Seed the sample fixture pack's Hindsight banks from the fixtures' own files.
 *
 *   node eval/make-fixtures.mjs --out /tmp/eval-fixtures
 *   node eval/seed-fixtures.mjs --fixtures /tmp/eval-fixtures --dry-run
 *   node eval/seed-fixtures.mjs --fixtures /tmp/eval-fixtures
 *
 * Each fixture repository resolves its own bank through the plugin's normal
 * project resolution (`bankIdTemplate`), so the memory arms read the bank they
 * would read in a session. The seeding rule follows `eval/README.md`: the
 * repository's own files only — README, AGENTS.md and the source/tests under
 * `src/` and `test/` — never a task's expected answer, and nothing outside the
 * checkout.
 *
 * The documents are retained one per file with a stable `document_id`, so a
 * rerun replaces rather than duplicates. `--dry-run` prints the plan and never
 * contacts the daemon.
 *
 * A 500 from the retain endpoint means the daemon's retain LLM is misconfigured
 * (the extraction model is gone or unreachable); this script cannot seed around
 * that — check the daemon profile's `HINDSIGHT_API_LLM_*` settings first.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { listPages, readPage, requestHindsight, retainMemories } from '../lib/http-client.js'
import { resolveRuntimeTarget } from '../lib/memory-lane.js'

const MAX_FILE_BYTES = 64 * 1024
const MAX_FILES = 40
const ALLOWED = /\.(?:md|mjs|c?js|json|txt|ya?ml)$/i
const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm', 'dist', 'coverage'])
const MEMORY_FILE = 'memories.json'
const PAGE_FILE = 'page.json'

/**
 * Collect the files worth seeding, deterministically.
 *
 * @param {string} root
 * @returns {Array<{path: string, relative: string, content: string}>}
 */
export function collectFixtureFiles(root) {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (SKIP_DIRS.has(name)) continue
      const full = join(dir, name)
      const stat = statSync(full)
      if (stat.isDirectory()) {
        walk(full)
        continue
      }
      if (files.length >= MAX_FILES) return
      if (name === MEMORY_FILE || name === PAGE_FILE) continue
      if (!ALLOWED.test(name) || stat.size > MAX_FILE_BYTES) continue
    files.push({ path: full, relative: relative(root, full).split(sep).join('/'), content: readFileSync(full, 'utf8') })
    }
  }
  walk(root)
  return files
}

export function parseArgs(argv = []) {
  const args = { fixtures: '', dryRun: false, json: false, keepMemories: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index])
    if (raw === '--dry-run') args.dryRun = true
    else if (raw === '--json') args.json = true
    else if (raw === '--keep-memories') args.keepMemories = true
    else if (raw === '--fixtures') {
      const value = argv[++index]
      if (!value) throw new Error('--fixtures requires a directory')
      args.fixtures = String(value)
    } else if (raw.startsWith('--fixtures=')) args.fixtures = raw.slice('--fixtures='.length)
    else if (raw === '--help' || raw === '-h') args.help = true
    else throw new Error(`unknown argument: ${raw}`)
  }
  return args
}

async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`seed: ${error.message}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write('Usage: node eval/seed-fixtures.mjs --fixtures <dir> [--dry-run] [--json] [--keep-memories]\n')
    return 0
  }
  if (!args.fixtures) {
    process.stderr.write('seed: --fixtures is required\n')
    return 2
  }
  const taskFile = join(args.fixtures, 'tasks.json')
  const taskSet = JSON.parse(readFileSync(taskFile, 'utf8'))
  const plan = []
  for (const task of taskSet.tasks ?? []) {
    const cwd = String(task.cwd ?? '').replace('${DSH_EVAL_FIXTURE_ROOT}', args.fixtures)
    if (!cwd) continue
    let target
    try {
      target = resolveRuntimeTarget(cwd)
    } catch (error) {
      plan.push({ task: task.id, cwd, error: String(error?.message ?? error) })
      continue
    }
    const files = collectFixtureFiles(cwd)
    plan.push({ task: task.id, cwd, bank: target.resolution.bank, files: files.length })
  }
  if (args.dryRun) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    return 0
  }
  const results = []
  let failures = 0
  for (const entry of plan) {
    if (entry.error) {
      failures += 1
      process.stderr.write(`seed: ${entry.task}: ${entry.error}\n`)
      results.push({ ...entry, ok: false })
      continue
    }
    const target = resolveRuntimeTarget(entry.cwd)
    const items = collectFixtureFiles(entry.cwd).map((file) => ({
      content: `Fixture file ${file.relative} of ${basename(entry.cwd)}:\n\n${file.content}`,
      document_id: `fixture-${basename(entry.cwd)}-${file.relative.replace(/[^A-Za-z0-9._-]+/g, '-')}`,
      context: `fixture ${basename(entry.cwd)} · ${file.relative}`,
      tags: ['source:fixture-files', 'harness:eval'],
    }))
    // A generated needle fixture keeps its deployment profile here, outside the
    // checkout on purpose: the only way to learn the values is project memory.
    // Memory documents live outside the checkout (a sibling `memories/<id>.json`)
    // so the agent cannot read them from its working tree; an in-repo file is
    // still accepted for hand-written fixtures.
    const externalMemoryPath = join(dirname(entry.cwd), 'memories', `${basename(entry.cwd)}.json`)
    const memoryPath = existsSync(externalMemoryPath) ? externalMemoryPath : join(entry.cwd, MEMORY_FILE)
    if (existsSync(memoryPath)) {
      const memories = JSON.parse(readFileSync(memoryPath, 'utf8'))
      for (const memory of Array.isArray(memories) ? memories : []) {
        if (!memory || typeof memory.content !== 'string') continue
        items.push({
          content: memory.content,
          document_id: memory.document_id ?? `memory-${items.length}`,
          context: memory.role === 'needle' ? 'deployment profile' : 'profile variant',
          tags: ['source:fixture-profile', 'harness:eval'],
        })
      }
    }
    if (items.length === 0) {
      process.stderr.write(`seed: ${entry.task}: no files to seed\n`)
      failures += 1
      results.push({ ...entry, ok: false, error: 'no files to seed' })
      continue
    }
    // Extraction is per-chunk LLM work; a bank with dozens of documents needs
    // batches, or one call times out before it reaches the per-item level.
    const BATCH = 8
    let result = { ok: true, status: 200, error: null }
    for (let offset = 0; offset < items.length && result.ok; offset += BATCH) {
      const batch = items.slice(offset, offset + BATCH)
      result = await retainMemories({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        bankId: target.resolution.bank,
        items: batch,
        async: false,
        strategy: 'document',
        tags: ['source:fixture', 'harness:eval'],
        timeoutMs: 180_000,
      })
      if (!result.ok) {
        process.stderr.write(`seed: ${entry.task}: batch ${offset / BATCH + 1} failed (${result.status} ${result.error})\n`)
      }
    }
    if (!result.ok) {
      failures += 1
      process.stderr.write(`seed: ${entry.task}: bank ${target.resolution.bank}: ${result.status} ${result.error}\n`)
      results.push({ ...entry, ok: false, status: result.status, error: result.error })
      continue
    }
    if (!args.json) process.stdout.write(`seeded ${entry.task}: ${items.length} file(s) → ${target.resolution.bank}\n`)
    // A secret that stays on disk is not a secret: the agent can read any path.
    // Once the profile documents are in the bank, the file is removed, so the
    // only way to learn the values is the injected memory block.
    if (memoryPath === externalMemoryPath && existsSync(memoryPath) && args.keepMemories !== true) {
      rmSync(memoryPath, { force: true })
      if (!args.json) process.stdout.write(`seeded ${entry.task}: profile documents removed from disk (bank only)\n`)
    }
    const externalPagePath = join(dirname(entry.cwd), 'pages', `${basename(entry.cwd)}.json`)
    const pagePath = existsSync(externalPagePath) ? externalPagePath : join(entry.cwd, PAGE_FILE)
    let pageId = null
    let pageReady = null
    if (existsSync(pagePath)) {
      const page = JSON.parse(readFileSync(pagePath, 'utf8'))
      const created = await requestHindsight({
        apiUrl: target.server.apiUrl,
        apiToken: target.server.token,
        bankId: target.resolution.bank,
        path: '/pages',
        method: 'POST',
        body: {
          name: String(page.name ?? `${basename(entry.cwd)} overview`),
          source_query: String(page.source_query ?? 'Summarize this repository.'),
          tags: Array.isArray(page.tags) ? page.tags : ['source:fixture-files'],
          max_tokens: 1200,
        },
        timeoutMs: 60_000,
      })
      pageId = String(created.data?.page_id ?? created.data?.id ?? '')
      if (!created.ok || !pageId) {
        // A rerun finds the page from the previous seed: reuse it when its name
        // matches, so seeding stays idempotent.
        if (created.status === 409) {
          const tree = await listPages({ apiUrl: target.server.apiUrl, apiToken: target.server.token, bankId: target.resolution.bank, useCache: false })
          const wanted = String(page.name ?? `${basename(entry.cwd)} overview`)
          const found = (tree.pages ?? []).find((candidate) => candidate.name === wanted)
          pageId = found?.id ? String(found.id) : ''
        }
        if (!pageId) {
          failures += 1
          process.stderr.write(`seed: ${entry.task}: page failed ${created.status} ${created.error}\n`)
          results.push({ ...entry, seeded: items.length, ok: false, error: `page failed ${created.status} ${created.error}` })
          continue
        }
      }
      // Page bodies are generated asynchronously; wait until it has text so the
      // pages-only arm cannot fall back to recall on an empty page.
      pageReady = false
      for (let attempt = 0; attempt < 30 && !pageReady; attempt += 1) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 3000))
        const read = await readPage({ apiUrl: target.server.apiUrl, apiToken: target.server.token, bankId: target.resolution.bank, pageId, useCache: false })
        pageReady = Boolean(read.ok && read.content.trim().length > 0)
      }
      if (!args.json) process.stdout.write(`seeded ${entry.task}: page ${pageId} ${pageReady ? 'ready' : 'still generating'}\n`)
      if (!pageReady) failures += 1
    }
    results.push({
      ...entry,
      seeded: items.length,
      pageId,
      ready: pageReady,
      ok: pageReady !== false,
    })
  }
  if (args.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
  return failures === 0 ? 0 : 1
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href : false
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  process.exitCode = await main()
}

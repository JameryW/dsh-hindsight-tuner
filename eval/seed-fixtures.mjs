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
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { retainMemories } from '../lib/http-client.js'
import { resolveRuntimeTarget } from '../lib/memory-lane.js'

const MAX_FILE_BYTES = 64 * 1024
const MAX_FILES = 40
const ALLOWED = /\.(?:md|mjs|c?js|json|txt|ya?ml)$/i
const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm', 'dist', 'coverage'])
const MEMORY_FILE = 'memories.json'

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
      if (name === MEMORY_FILE) continue
      if (!ALLOWED.test(name) || stat.size > MAX_FILE_BYTES) continue
      files.push({ path: full, relative: relative(root, full), content: readFileSync(full, 'utf8') })
    }
  }
  walk(root)
  return files
}

export function parseArgs(argv = []) {
  const args = { fixtures: '', dryRun: false, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index])
    if (raw === '--dry-run') args.dryRun = true
    else if (raw === '--json') args.json = true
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
    process.stdout.write('Usage: node eval/seed-fixtures.mjs --fixtures <dir> [--dry-run] [--json]\n')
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
  if (args.dryRun || args.json) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    if (args.dryRun) return 0
  }
  let failures = 0
  for (const entry of plan) {
    if (entry.error) {
      failures += 1
      process.stderr.write(`seed: ${entry.task}: ${entry.error}\n`)
      continue
    }
    const target = resolveRuntimeTarget(entry.cwd)
    const items = collectFixtureFiles(entry.cwd).map((file) => ({
      content: `Fixture file ${file.relative} of ${basename(entry.cwd)}:\n\n${file.content}`,
      document_id: `fixture-${basename(entry.cwd)}-${file.relative.replace(/[^A-Za-z0-9._-]+/g, '-')}`,
      context: `fixture ${basename(entry.cwd)} · ${file.relative}`,
    }))
    // A generated needle fixture keeps its deployment profile here, outside the
    // checkout on purpose: the only way to learn the values is project memory.
    const memoryPath = join(entry.cwd, MEMORY_FILE)
    if (existsSync(memoryPath)) {
      const memories = JSON.parse(readFileSync(memoryPath, 'utf8'))
      for (const memory of Array.isArray(memories) ? memories : []) {
        if (!memory || typeof memory.content !== 'string') continue
        items.push({
          content: memory.content,
          document_id: memory.document_id ?? `memory-${items.length}`,
          context: memory.role === 'needle' ? 'deployment profile' : 'profile variant',
        })
      }
    }
    if (items.length === 0) {
      process.stderr.write(`seed: ${entry.task}: no files to seed\n`)
      failures += 1
      continue
    }
    const result = await retainMemories({
      apiUrl: target.server.apiUrl,
      apiToken: target.server.token,
      bankId: target.resolution.bank,
      items,
      async: false,
      strategy: 'document',
      tags: ['source:fixture', 'harness:eval'],
      timeoutMs: 120_000,
    })
    if (!result.ok) {
      failures += 1
      process.stderr.write(`seed: ${entry.task}: bank ${entry.resolution?.bank ?? target.resolution.bank}: ${result.status} ${result.error}\n`)
    } else {
      process.stdout.write(`seeded ${entry.task}: ${items.length} file(s) → ${target.resolution.bank}\n`)
    }
  }
  return failures === 0 ? 0 : 1
}

const invokedDirectly = (() => {
  try {
    return import.meta.url === new URL(`file://${process.argv[1]}`).href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  process.exitCode = await main()
}

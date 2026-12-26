#!/usr/bin/env node
/**
 * Measure fact delivery without running a model.
 *
 * For each fixture task it recovers the expected needle triple by matching the
 * checker's hash against the deployment profiles the bank returns, then asks the
 * wrapper for the governed block under one or more configurations and reports
 * whether the exact values reached the model.
 *
 * Usage:
 *   node eval/fact-delivery.mjs --fixtures /tmp/eval-light \
 *     --config old:floor=0,page=5,detail=full \
 *     --config new:floor=15,page=2,detail=slim [--json]
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { governedMemory } from './agents/memory-lane.mjs'
import { createMemoryLane } from '../lib/memory-lane.js'
import { normalizeConfig } from '../index.js'
import { estimateTokens } from '../lib/tokens.js'

function parseArgs(argv) {
  const options = { fixtures: '', configs: [], json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--fixtures') options.fixtures = argv[++index] ?? ''
    else if (arg === '--config') options.configs.push(argv[++index] ?? '')
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
  }
  return options
}

function parseConfig(spec) {
  const [name, rest = ''] = String(spec).split(':')
  const env = {
    HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy',
  }
  const shown = { floor: 0, page: 5, detail: 'full', negation: 'false', cap: 0, readahead: 'false', view: 'truncate', rank: 'overlap' }
  for (const part of rest.split(',').filter(Boolean)) {
    const [key, value] = part.split('=')
    if (key === 'floor') env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_FLOOR_PCT = value
    else if (key === 'page') env.HINDSIGHT_TUNER_HIERARCHY_PAGE_LIMIT = value
    else if (key === 'detail') env.HINDSIGHT_TUNER_HIERARCHY_STRUCTURE_DETAIL = value
    else if (key === 'negation') env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_NEGATION = value
    else if (key === 'readahead') env.HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD = value
    else if (key === 'view') env.HINDSIGHT_TUNER_VIEW_POLICY = value
    else if (key === 'rank') env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_RANK = value
    else if (key === 'cap') {
      env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS = value
      env.HINDSIGHT_TUNER_BUDGET_POLICY = 'off'
    }
    if (key in shown) shown[key] = value
  }
  return { name, env, shown }
}

function expectedHashOf(checkPath) {
  const source = readFileSync(checkPath, 'utf8')
  const match = /const expectedHash = "([0-9a-f]{64})"/.exec(source)
  return match ? match[1] : null
}

function hashTriple(triple) {
  return createHash('sha256').update(JSON.stringify(triple)).digest('hex')
}

/** Candidate deployment triples the bank's own recall returns. */
export function candidatesFrom(text) {
  const found = []
  const seen = new Set()
  const patterns = [
    /deployment profile[^\n]*?timeoutMs=(\d+)[^\n]*?retries=(\d+)[^\n]*?endpoint=(\S+)/gi,
    /timeoutMs=(\d+)[^\n]*?retries=(\d+)[^\n]*?endpoint=(\S+)/gi,
  ]
  for (const pattern of patterns) {
    for (const match of String(text).matchAll(pattern)) {
      const candidate = {
        timeoutMs: Number(match[1]),
        retries: Number(match[2]),
        endpoint: match[3].replace(/[.,;。；]+$/, ''),
      }
      const key = `${candidate.timeoutMs}|${candidate.retries}|${candidate.endpoint}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push(candidate)
    }
  }
  return found
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether the governed block carries the whole recovered triple on one line.
 *
 * The expected hash binds timeoutMs, retries and endpoint together, so a
 * distractor that shares only the timeout/retries pair is not delivery.
 */
export function deliveredTriple(text, expected) {
  const fields = [
    [`timeoutMs=${expected.timeoutMs}`, '(?![0-9])'],
    [`retries=${expected.retries}`, '(?![0-9])'],
    [`endpoint=${expected.endpoint}`, '(?![A-Za-z0-9_/?#&=%+~:-]|\\.[A-Za-z0-9])'],
  ].map(([field, boundary]) => new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(field)}${boundary}`))
  return String(text ?? '').split(/\r?\n/).some((line) => fields.every((field) => field.test(line)))
}

function expectedTriple({ prompt, cwd, checkPath }) {
  const hash = expectedHashOf(checkPath)
  if (!hash) return null
  const settings = normalizeConfig({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  const lane = createMemoryLane({ ...settings, autoSeed: false, retainSessions: false, manageBankConfig: false })
  // Recall is not perfectly stable right after a bank is seeded (extraction and
  // indexing lag), so recovery tries the prompt and two distilled queries before
  // giving up. This only recovers the expected values; delivery is measured with
  // the plain prompt.
  const queries = [
    prompt,
    'deployment profile exact values timeoutMs retries endpoint',
    'deployment profile timeoutMs retries endpoint',
  ]
  return (async () => {
    for (const query of queries) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const raw = await lane.fetchTurnRecall({ cwd, promptText: query })
        for (const candidate of candidatesFrom(raw ?? '')) {
          if (hashTriple(candidate) === hash) return candidate
        }
      }
    }
    return null
  })()
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help || !options.fixtures) {
    console.log('usage: node eval/fact-delivery.mjs --fixtures <dir> --config name:floor=15,page=2,detail=slim [...] [--json]')
    process.exit(options.help ? 0 : 1)
  }
  const configs = (options.configs.length > 0
    ? options.configs
    : ['old:floor=0,page=5,detail=full', 'new:floor=15,page=2,detail=slim']).map(parseConfig)
  const tasksFile = JSON.parse(readFileSync(join(options.fixtures, 'tasks.json'), 'utf8'))
  const tasks = Array.isArray(tasksFile) ? tasksFile : (tasksFile.tasks ?? [])
  const root = process.env.DSH_EVAL_FIXTURE_ROOT || options.fixtures
  const rows = []
  for (const task of tasks) {
    const cwd = String(task.cwd ?? '').replace('${DSH_EVAL_FIXTURE_ROOT}', root)
    const checkPath = join(options.fixtures, 'checks', `${task.id}.mjs`)
    if (!existsSync(checkPath)) continue
    const expected = await expectedTriple({ prompt: task.prompt, cwd, checkPath })
    if (!expected) {
      // Keep the task in every configured arm's denominator. Dropping it made
      // delivery look better whenever the bank failed to return the needle.
      for (const config of configs) {
        rows.push({
          task: task.id,
          config: config.name,
          delivered: false,
          unrecoverable: true,
          tokens: 0,
          evidence: 0,
          note: 'expected triple not recoverable from the bank',
        })
      }
      continue
    }
    for (const config of configs) {
      const settings = normalizeConfig({}, config.env)
      const governed = await governedMemory({ prompt: task.prompt, cwd, settings })
      const text = governed?.text ?? ''
      // The values must appear as the same triple on one line: `retries=3` and
      // the timeout also belong to distractor notes, so a partial match counts
      // as a miss. This also requires the recovered endpoint, not only the pair.
      const delivered = deliveredTriple(text, expected)
      rows.push({
        task: task.id,
        config: config.name,
        delivered,
        tokens: governed?.tokens ?? estimateTokens(text),
        evidence: (text.match(/证据：/g) ?? []).length,
        note: delivered ? '' : 'needle absent from the governed block',
      })
    }
  }
  if (options.json) {
    console.log(JSON.stringify({ fixtures: options.fixtures, rows }, null, 2))
    return
  }
  for (const config of configs) {
    const group = rows.filter((row) => row.config === config.name)
    const recoverable = group.filter((row) => row.unrecoverable !== true)
    const delivered = group.filter((row) => row.delivered === true).length
    const tokens = recoverable.length ? Math.round(recoverable.reduce((sum, row) => sum + row.tokens, 0) / recoverable.length) : 0
    console.log(`${config.name.padEnd(6)} cap ${config.shown.cap || 'profile'} floor ${config.shown.floor} page ${config.shown.page} ${config.shown.detail} negation ${config.shown.negation} readahead ${config.shown.readahead} view ${config.shown.view} rank ${config.shown.rank}`
      + ` | delivered ${delivered}/${group.length} | recoverable ${delivered}/${recoverable.length} | avg tokens ${tokens}`)
  }
  for (const row of rows.filter((entry) => entry.delivered === false)) {
    console.log(`  miss ${row.task} [${row.config}] ${row.note}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`fact-delivery: ${error?.stack ?? error}`)
    process.exit(1)
  })
}

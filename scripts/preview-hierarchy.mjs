#!/usr/bin/env node
/**
 * Read-only preview of the hierarchy view for one question.
 *
 *   node scripts/preview-hierarchy.mjs --query "为什么保留 recall 而不是 pages"
 *   node scripts/preview-hierarchy.mjs --query "..." --budget 800 --grain relation
 *   node scripts/preview-hierarchy.mjs --query "..." --json
 *
 * The opt-in policies change what a turn injects, which is hard to judge from a
 * config diff. This answers "what would the model actually receive?" without
 * touching the profile config, without writing the tuner journal, and without
 * changing any default: it reads the bank the way the lane does, runs the same
 * planner, composer, fusion and compiler, and prints the result.
 *
 * Local-only. Refuses a non-loopback API URL, like the rest of the plugin.
 */
import { hierarchyView, planHierarchyRetrieval } from '../lib/retrieval/hierarchy.js'
import { createMemoryLane, resolveRuntimeTarget, retrievalPolicyFor } from '../lib/memory-lane.js'
import { setJournalMuted } from '../lib/log.js'
import { isLoopbackUrl } from '../lib/local-api.js'
import { normalizeConfig } from '../index.js'
import { estimateTokens } from '../lib/tokens.js'

export const PREVIEW_VERSION = 'dsh-hindsight-tuner/hierarchy-preview@1'

const USAGE = `Usage: node scripts/preview-hierarchy.mjs --query <text> [options]

  --query <text>     the user question to plan and compile for (required)
  --budget <tokens>  inject ceiling for the view (default: the configured
                     maxInjectTokens, 2400 when that is unset)
  --cwd <dir>        resolves the project and its bank (default: cwd)
  --json             print one JSON object instead of the rendered tree
  -h, --help         show this help

Read-only: no profile writes, no journal rows, no defaults changed. The bank is
read exactly like the opt-in hierarchy retrieval policy reads it.`

const VALUE_FLAGS = new Set(['--query', '--budget', '--cwd'])
const BOOLEAN_FLAGS = new Set(['--json', '--help', '-h'])

/**
 * @param {string[]} argv
 * @returns {{query: string, budget: number, grain: string | null, cwd: string | null, json: boolean, help: boolean}}
 */
export function parseArgs(argv = []) {
  const args = { query: '', budget: null, cwd: null, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index])
    const equals = raw.indexOf('=')
    const name = equals > 0 ? raw.slice(0, equals) : raw
    if (name === '--help' || name === '-h') {
      args.help = true
      continue
    }
    if (name === '--json') {
      args.json = true
      continue
    }
    if (!VALUE_FLAGS.has(name)) throw new Error(`unknown argument: ${name}`)
    const value = equals > 0 ? raw.slice(equals + 1) : argv[++index]
    if (value === undefined || String(value).trim() === '') throw new Error(`${name} requires a value`)
    if (name === '--query') args.query = String(value)
    else if (name === '--budget') {
      const budget = Number(value)
      if (!Number.isFinite(budget) || budget <= 0) throw new Error('--budget must be a positive number')
      args.budget = Math.trunc(budget)
    } else args.cwd = String(value)
  }
  return args
}

/**
 * The ceiling a first turn actually gets.
 *
 * Under `budgetPolicy: adaptive` the first recall of a session takes the deep
 * tier (capped by `maxInjectTokens`); otherwise the cap is the ceiling. Exported
 * because a hard-coded 2400 would quietly misreport a profile that tuned either
 * number, and that is worth a test.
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
  return { budget: Math.trunc(cap), source: 'maxInjectTokens' }
}

/**
 * Render the preview for a compiled result. Kept separate from the reads so the
 * formatting can be checked without a bank.
 *
 * @param {object} preview
 * @returns {string}
 */
export function formatPreview(preview) {
  const lines = []
  lines.push(`policy    ${preview.policy}${preview.policyForced ? ' (forced for this preview)' : ' (the shared profile pins it, so this is what a turn injects today)'}`)
  lines.push(
    `plan      grain ${preview.grain} · channels ${preview.channels.join(' then ')} · leaf recall ${preview.recallBudget} tokens`
      + ` · view ceiling ${preview.budget} (${preview.budgetSource})`,
  )
  if (preview.payload === false) {
    lines.push('read      nothing: the lane returned no payload (autoInject none, a disabled lane, or an empty bank)')
    return lines.join('\n')
  }
  const read = [
    `${preview.pages} page section(s)`,
    `${preview.bullets} recall bullet(s)`,
    `${preview.evidenceLines} evidence line(s)`,
  ]
  if (preview.unattached > 0) read.push(`${preview.unattached} section(s) of unattached evidence`)
  if (preview.deduped > 0) read.push(`${preview.deduped} bullet(s) already in the page`)
  lines.push(`read      ${read.join(' · ')}`)
  if (preview.view === null) {
    lines.push('view      declined (nothing shares a word with the question); the governor would truncate instead')
    return lines.join('\n')
  }
  lines.push('compiler  hierarchy (a turn compiles this only when viewPolicy resolves to hierarchy; otherwise the governor truncates)')
  lines.push(
    `view      ${preview.view.tokens} of ${preview.budget} tokens · kept ${preview.view.kept} of ${preview.view.blocks} sections`
      + ` · hits ${preview.view.hits} · evidence ${preview.view.evidence.kept}`
      + (preview.view.evidence.dropped > 0 ? ` (${preview.view.evidence.dropped} did not fit)` : ''),
  )
  lines.push('')
  lines.push(preview.view.text)
  return lines.join('\n')
}

async function readPayload(cwd, query) {
  const settings = normalizeConfig({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  const lane = createMemoryLane({ ...settings, autoSeed: false, retainSessions: false, manageBankConfig: false })
  setJournalMuted(true)
  try {
    const text = await lane.fetchTurnRecall({ cwd, promptText: query })
    return { text }
  } finally {
    setJournalMuted(false)
  }
}

async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`preview: ${error.message}\n`)
    process.stderr.write('preview: run node scripts/preview-hierarchy.mjs --help\n')
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!args.query.trim()) {
    process.stderr.write('preview: --query is required\n')
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const cwd = args.cwd ?? process.cwd()
  const target = resolveRuntimeTarget(cwd)
  if (!isLoopbackUrl(target.server.apiUrl)) {
    process.stderr.write(`preview: refusing a non-loopback API URL (${target.server.apiUrl})\n`)
    return 2
  }
  if (target.server.disabled) {
    process.stderr.write('preview: Hindsight is disabled for this directory\n')
    return 2
  }
  const settings = normalizeConfig({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  // The lane classifies the grain itself; the preview reports what the policy
  // would choose rather than letting a flag disagree with the payload.
  const plan = planHierarchyRetrieval({
    promptText: args.query,
    mode: settings.autoInject ?? 'pages',
    pageLimit: settings.pageSearchLimit ?? 5,
    recallMaxTokens: settings.recallMaxTokens ?? 2000,
  })
  const settingsForReport = normalizeConfig({}, { HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy' })
  // The ceiling a first turn actually gets: the deep tier under the adaptive
  // policy, capped by maxInjectTokens. A hard-coded 2400 would quietly misreport
  // a profile that tuned either number.
  const resolved = resolveBudget(settingsForReport, args.budget)
  const budget = resolved.budget
  const budgetSource = resolved.source
  // The shared profile wins over the bundle row, so a pinned policy must be
  // reported rather than silently overridden: the preview would then be showing
  // a real turn's payload while calling it a hierarchy preview.
  const policy = retrievalPolicyFor(target.effective, settingsForReport)
  const read = await readPayload(cwd, args.query)
  const text = read.text ?? ''
  const counts = {
    pages: (text.match(/^## .*\(pageId: /gm) ?? []).length,
    bullets: (text.match(/^- \[/gm) ?? []).length,
    evidenceLines: (text.match(/^证据：/gm) ?? []).length,
    unattached: text.includes('未挂接证据') ? 1 : 0,
    deduped: 0,
  }
  const view = read.text
    ? hierarchyView({ text: read.text, contextText: args.query, grain: plan.grain, budget, count: estimateTokens })
    : null
  const preview = {
    version: PREVIEW_VERSION,
    bank: target.resolution.bank,
    query: args.query,
    policy,
    policyForced: policy === 'hierarchy',
    grain: plan.grain,
    action: plan.action,
    channels: plan.channels,
    recallBudget: plan.recallBudget,
    budget,
    budgetSource,
    payload: read.text !== null,
    pages: counts.pages,
    bullets: counts.bullets,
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
  process.stdout.write(args.json ? `${JSON.stringify(preview, null, 2)}\n` : `${formatPreview(preview)}\n`)
  return 0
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

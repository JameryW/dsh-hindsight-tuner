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
import { hierarchyView, composeHierarchySections, expandPageHits, fuseHierarchyChannels, indexPageTree, planHierarchyRetrieval, retainExpandedPages } from '../lib/retrieval/hierarchy.js'
import { listPages, readPage, recallMemories, searchPages } from '../lib/http-client.js'
import { isLoopbackUrl } from '../lib/local-api.js'
import { pagePayloadCeiling, resolveRuntimeTarget } from '../lib/memory-lane.js'
import { estimateTokens } from '../lib/tokens.js'

export const PREVIEW_VERSION = 'dsh-hindsight-tuner/hierarchy-preview@1'

const USAGE = `Usage: node scripts/preview-hierarchy.mjs --query <text> [options]

  --query <text>     the user question to plan and compile for (required)
  --budget <tokens>  inject ceiling for the view (default 2400)
  --grain <name>     fact | summary | relation (default: classified from --query)
  --cwd <dir>        resolves the project and its bank (default: cwd)
  --json             print one JSON object instead of the rendered tree
  -h, --help         show this help

Read-only: no profile writes, no journal rows, no defaults changed. The bank is
read exactly like the opt-in hierarchy retrieval policy reads it.`

const VALUE_FLAGS = new Set(['--query', '--budget', '--grain', '--cwd'])
const BOOLEAN_FLAGS = new Set(['--json', '--help', '-h'])

/**
 * @param {string[]} argv
 * @returns {{query: string, budget: number, grain: string | null, cwd: string | null, json: boolean, help: boolean}}
 */
export function parseArgs(argv = []) {
  const args = { query: '', budget: 2400, grain: null, cwd: null, json: false, help: false }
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
    } else if (name === '--grain') {
      if (!['fact', 'summary', 'relation'].includes(String(value))) {
        throw new Error('--grain must be fact, summary or relation')
      }
      args.grain = String(value)
    } else args.cwd = String(value)
  }
  return args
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
  lines.push(`plan      grain ${preview.grain} · channels ${preview.channels.join(' then ')} · leaf recall ${preview.recallBudget} tokens`)
  lines.push(
    `read      ${preview.pages} page(s) · ${preview.bullets} recall bullet(s) · attached ${preview.attached} · unattached ${preview.unattached}`
      + (preview.deduped > 0 ? ` · deduped ${preview.deduped}` : ''),
  )
  if (preview.view === null) {
    lines.push(`view      declined (nothing shares a word with the question); the governor would truncate instead`)
    return lines.join('\n')
  }
  lines.push(
    `view      ${preview.view.tokens} of ${preview.budget} tokens · kept ${preview.view.kept} of ${preview.view.blocks} sections`
      + ` · hits ${preview.view.hits} · evidence ${preview.view.evidence.kept}`
      + (preview.view.evidence.dropped > 0 ? ` (${preview.view.evidence.dropped} did not fit)` : ''),
  )
  lines.push('')
  lines.push(preview.view.text)
  return lines.join('\n')
}

async function readBank(target, query, grain, plan) {
  const auth = {
    apiUrl: target.server.apiUrl,
    apiToken: target.server.token,
    tokenProvider: undefined,
    bankId: target.resolution.bank,
    timeoutMs: Number(target.effective.injectTimeoutMs ?? 7000) || 7000,
  }
  let pages = []
  let bullets = 0
  let attached = 0
  let unattached = 0
  let deduped = 0
  let pagesText = null
  let recallText = null
  for (const channel of plan.channels) {
    if (channel === 'pages') {
      const search = await searchPages({ ...auth, query, limit: plan.pageLimit })
      if (!search.ok) continue
      const tree = await listPages({ ...auth, useCache: false })
      if (!tree.ok) continue
      const indexed = indexPageTree(tree.roots)
      const byId = new Map(indexed.map((page) => [page.id, page]))
      const parentIds = new Map(indexed.map((page) => [page.id, page.parentId]))
      const hits = (search.results ?? []).slice(0, plan.pageLimit)
      const expansion = expandPageHits({ pages: indexed, hitIds: hits.map((hit) => hit.id), grain })
      // Mirror the lane: search hits and expanded neighbours are hydrated the
      // same way, a page that cannot be read falls back to its snippet, and an
      // expansion that does not share the hit's version/acl is dropped.
      const candidates = hits.map((hit) => ({
        id: hit.id,
        title: hit.name || hit.path || hit.id,
        path: byId.get(hit.id)?.path ?? String(hit.path ?? ''),
        snippet: hit.snippet ?? '',
        body: '',
        hit: hit.listed !== true,
        stale: byId.get(hit.id)?.stale === true,
      }))
      for (const id of expansion.expanded) {
        const known = byId.get(id)
        candidates.push({
          id,
          title: known?.name || id,
          path: known?.path || '',
          snippet: known?.description || '',
          body: '',
          expanded: true,
          stale: known?.stale === true,
        })
      }
      const hydrated = await Promise.all(candidates.map(async (candidate) => {
        if (candidate.body && candidate.body.trim()) return candidate
        const page = await readPage({ ...auth, pageId: candidate.id })
        if (page.ok && page.content.trim()) return { ...candidate, body: page.content.trim() }
        const snippet = String(candidate.snippet ?? '').trim()
        return snippet ? { ...candidate, body: snippet } : null
      }))
      const items = retainExpandedPages(hydrated.filter(Boolean), parentIds).map((item) => ({
        id: item.id,
        title: item.title,
        path: item.path,
        stale: item.stale === true,
        hit: item.hit === true,
        body: item.body,
      }))
      pagesText = items.length > 0
        ? composeHierarchySections(items, pagePayloadCeiling(plan.recallBudget)).join('\n\n')
        : null
      pages = items
    } else {
      const recall = await recallMemories({ ...auth, query, maxTokens: plan.recallBudget, budget: 'low' })
      if (!recall.ok) continue
      const results = recall.results ?? []
      bullets = results.length
      recallText = results.length > 0 ? results.map((item) => `- [${item.type}] ${item.text}`).join('\n') : null
    }
  }
  const fused = fuseHierarchyChannels({ pagesText, recallText })
  attached = fused.attached
  unattached = fused.unattached
  deduped = fused.deduped
  return { text: fused.text, pages: pages.length, bullets, attached, unattached, deduped }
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
  const target = resolveRuntimeTarget(args.cwd ?? process.cwd())
  if (!isLoopbackUrl(target.server.apiUrl)) {
    process.stderr.write(`preview: refusing a non-loopback API URL (${target.server.apiUrl})\n`)
    return 2
  }
  if (target.server.disabled) {
    process.stderr.write('preview: Hindsight is disabled for this directory\n')
    return 2
  }
  const plan = planHierarchyRetrieval({
    promptText: args.query,
    grain: args.grain,
    pageLimit: target.effective.pageSearchLimit ?? 5,
  })
  const grain = plan.grain
  const read = await readBank(target, args.query, grain, plan)
  const view = read.text
    ? hierarchyView({ text: read.text, contextText: args.query, grain, budget: args.budget, count: estimateTokens })
    : null
  const preview = {
    version: PREVIEW_VERSION,
    bank: target.resolution.bank,
    query: args.query,
    grain,
    channels: plan.channels,
    recallBudget: plan.recallBudget,
    budget: args.budget,
    pages: read.pages,
    bullets: read.bullets,
    attached: read.attached,
    unattached: read.unattached,
    deduped: read.deduped,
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

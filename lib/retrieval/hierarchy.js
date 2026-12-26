/**
 * Hierarchy-aware context compiler (v0.72, opt-in `viewPolicy: 'hierarchy'`).
 *
 * Hindsight still owns vector recall. This module does not embed text, does not
 * run ANN, and does not talk to a store. It takes an already-retrieved recall
 * and makes the hierarchy participate in *which* nodes are kept and *how* they
 * are shown to the model:
 *
 *   1. Build an explicit node: parent, ancestors, children, path, level.
 *   2. Score content, path, summary and context separately. Caller-supplied
 *      similarities in [0, 1] win; otherwise the score is lexical overlap with
 *      the current turn, normalized within this candidate set. That is a proxy
 *      for the multi-vector dot product, not a second embedding.
 *   3. Weight those four components by query grain (fact / summary / relation).
 *      The weights sit on the query, so a different question does not require
 *      rebuilding document vectors.
 *   4. Joint score:
 *        semantic + hierarchy + decayed ancestors + one-hop relations
 *        + evidence + reserved freshness + child-support − redundancy.
 *      Freshness stays 0 unless the node itself carries a measured value.
 *   5. Expand along parent, child, sibling and related edges inside the token
 *      budget. Expansion and ancestor mounting must share the seed's version
 *      and acl; a missing tag does not match a present one. Hits already in
 *      the candidate set are not dropped because of that rule.
 *   6. Render a tree (主题 / 子主题 / 摘要 / 关联) instead of a flat chunk list.
 *
 * The default injection policy stays `truncate`. These weights are a starting
 * point for an ablation, not a calibration on a real corpus.
 */
import { staleFlag } from '../http-client.js'
import { createRedundancyTracker, estimateTokens, splitBlocks } from '../tokens.js'
import {
  annotateHeadings,
  blockHeading,
  createMatcher,
  evidenceHints,
  extractTerms,
  needsEvidenceVerification,
  prepareMatchTarget,
} from '../view.js'

/** Schema id recorded with every hierarchy view. */
export const HIERARCHY_VIEW_VERSION = 'dsh-hindsight-tuner/hierarchy-view@1'

/**
 * Schema id recorded when `retrievalPolicy: hierarchy` chooses the channels.
 * Separate from the v0.24 adaptive router version: that table did not change.
 */
export const HIERARCHY_RETRIEVAL_VERSION = 'dsh-hindsight-tuner/hierarchy-retrieval@1'

/** Query grains that select a component-weight row. */
export const QUERY_GRAINS = Object.freeze(['fact', 'summary', 'relation'])

/**
 * Query-side component weights. Each row sums to 1 so the semantic term is a
 * convex combination: one dot product of content, path, summary and context.
 * Fact questions trust the body; summary questions trust the abstract; relation
 * questions trust the linked context. Not calibrated.
 */
export const DEFAULT_COMPONENT_WEIGHTS = Object.freeze({
  fact: Object.freeze({ content: 0.7, path: 0.1, summary: 0.1, context: 0.1 }),
  summary: Object.freeze({ content: 0.25, path: 0.25, summary: 0.4, context: 0.1 }),
  relation: Object.freeze({ content: 0.35, path: 0.15, summary: 0.15, context: 0.35 }),
})

/** Component names, in the order a footer and a journal row print them. */
export const COMPONENT_KEYS = Object.freeze(['content', 'path', 'summary', 'context'])

/**
 * Joint-score weights. `freshness` is reserved at 0 until a node carries a
 * measured age; a nonzero default would invent recency from a version tag.
 * `support` is the reverse aggregation: several hot children lift their parent.
 */
export const DEFAULT_JOINT_WEIGHTS = Object.freeze({
  semantic: 1,
  hierarchy: 0.35,
  parent: 0.45,
  graph: 0.3,
  evidence: 0.2,
  freshness: 0,
  redundancy: 0.35,
  support: 0.6,
})

/** Ancestor contribution decays by this factor per hop (ρ in the design note). */
export const DEFAULT_PARENT_DECAY = 0.6

/** Ancestors farther than this do not enter the parent term. */
export const DEFAULT_MAX_ANCESTOR_DEPTH = 4

/** A child counts as support for its parent at or above this semantic score. */
export const CHILD_SUPPORT_MIN_SEMANTIC = 0.5

/** At least this many hot children are required before a parent is promoted. */
export const CHILD_SUPPORT_MIN_COUNT = 2

/**
 * Subtracted from the joint score when the bank marked the page stale.
 * Freshness stays 0 either way: a boolean is not a measured age, and a fresh
 * page must not be rewarded just for lacking the flag.
 */
export const STALE_PENALTY = 0.35

/** Extra nodes expansion may add on top of the seeds. */
export const MAX_EXPANSION_NODES = 6

/**
 * How many nodes the greedy selection scans.
 *
 * Scoring is linear, selection is not: each round rescans candidates and each
 * candidate measures its redundancy against everything already selected. A page
 * body with a few thousand blocks took over a minute that way, which is fatal
 * inside a turn with a seven-second read deadline. The ceiling is far above what
 * a token budget can hold (a 2,400-token payload holds roughly 240 blocks), so
 * only a pathological payload reaches it, and there the cheapest-to-hold nodes
 * are the ones worth keeping. The pre-rank uses the same joint score with zero
 * redundancy, so it is an upper bound on what the node can reach.
 */
export const MAX_CANDIDATE_NODES = 256

/** Ceiling for a read-ahead recall request (`hierarchyReadAhead`). */
export const READ_AHEAD_CAP = 4000

/** A block without a heading gets a label this long, never a whole paragraph. */
const BODY_TITLE_CAP = 60

/**
 * Semantic floor for a page the bank's own search returned.
 *
 * It is a prior, not a score: small enough that a page matching the turn on its
 * own text still wins, large enough that a server hit is not discarded only
 * because the turn and the page share no words.
 */
export const HIT_SEMANTIC_FLOOR = 0.2

/**
 * Share of a hit page's prior that reaches its descendants.
 *
 * A hit page is the bank's cross-lingual judgement; its paragraphs are where the
 * answer lives. Without this a Chinese question over an English page keeps the
 * page heading and drops the paragraphs that share no words with the question.
 */
export const HIT_DESCENDANT_FACTOR = 0.75

const METADATA_LINE = /^(?:related(?:_ids)?|关联|version|acl|parent_id|ancestor_ids|path)\s*[:：]/i
const METADATA_LINE_MULTI = /^[^\S\n]*(?:related(?:_ids)?|关联|version|acl|parent_id|ancestor_ids|path)\s*[:：]/im
const RELATED_META = /^(?:related(?:_ids)?|关联)\s*[:：]\s*(.+)$/im
const VERSION_META = /^version\s*[:：]\s*(\S+)/im
const ACL_META = /^acl\s*[:：]\s*(\S+)/im

// Bare `依赖` is common in directives ("不要依赖本地 ollama", "删除多余依赖
// 的插件"), which are task instructions, not relationship questions. Keep the
// noun/verb senses that actually ask how two things relate.
const RELATION_CUE = /关系|对比|区别|关联|versus|related to|relationship|依赖关系|依赖于|依赖哪些|依赖什么|依赖(?:谁|哪个|哪)|依赖[^，。.!?！？\n]{0,20}(?:吗|么)|depends?\s+on|dependency\s+on|depend(?:s|ed|ency)\b/i
// Broad review / status / design questions want the upper layer of the tree
// (scope, architecture, decisions), not the leaf fact that happens to repeat
// the most query n-grams. Before this row only explicit "summarize" wording
// took the summary grain, so almost every real review prompt fell through to
// fact and the summary/path weights were effectively unused.
const SUMMARY_CUE = /概括|总结|综述|整体|全局|全面|概览|全景|现状|总体|方向|概览|overview|summar|审查|评审|审计|复盘|梳理|盘点|架构设计|整体架构|系统架构|架构评审|架构审查|设计和实现|设计与实现|设计方案|设计评审|设计审查|整体设计|代码设计|综合分析|效果如何|效果评估|运行状况|优化方向|改进方向|\breview\b|\baudit\b|\barchitect(?:ure|ural)?\b|\blandscape\b/i
// `哪些` alone is not a concrete-fact cue: "全面审查一下还有哪些设计问题" is an
// overview question. Only a data/parameter-shaped object keeps the fact grain
// when a summary cue is also present.
const FACT_CUE = /(?:什么|哪些)数据|具体|多少|参数|exactly|which|what data|how many/i

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function clamp01(value) {
  return clamp(value, 0, 1)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Which already-existing reads to run, and in which order.
 *
 * This is not a new index. Pages stand in for the higher abstraction layer and
 * recall stands in for leaf evidence. Both are requested on purpose: a wrong
 * upper page must not hide a fact, and a detail hit must not be returned
 * without its parent page when the deadline still has room. The lane skips the
 * second channel when less than the hybrid floor remains.
 *
 * `none` and `reflect` are not overridden. An explicit opt-out stays empty, and
 * reflection stays on the lane's own path.
 *
 * @param {object} [input]
 * @param {string} [input.promptText]
 * @param {string} [input.mode] legacy autoInject value
 * @param {number} [input.pageLimit]
 * @param {number} [input.recallMaxTokens]
 * @param {number} [input.deadlineMs]
 * @returns {object}
 */
export function planHierarchyRetrieval({
  promptText = '',
  grain: suppliedGrain = null,
  mode = 'pages',
  pageLimit = 5,
  recallMaxTokens = 2000,
  readAhead = false,
  deadlineMs = 0,
} = {}) {
  const configured = String(mode ?? 'pages').trim().toLowerCase()
  const budgetTokens = positiveBudget(recallMaxTokens, 2000)
  const base = {
    // A caller that already knows the grain (a preview tool, a replay) should not
    // get a plan whose channels disagree with the grain it was told about.
    grain: QUERY_GRAINS.includes(suppliedGrain) ? suppliedGrain : classifyQueryGrain(promptText),
    channels: [],
    policyVersion: HIERARCHY_RETRIEVAL_VERSION,
    budgetTokens: configured === 'none' ? 0 : budgetTokens,
    deadlineMs: positiveBudget(deadlineMs, 0),
    pageLimit: clamp(positiveBudget(pageLimit, 5), 1, 25),
  }
  if (configured === 'none') {
    return { ...base, action: 'none', reason: 'autoInject is none: explicit opt-out, no retrieval' }
  }
  if (configured === 'reflect') {
    return {
      ...base,
      action: 'reflect',
      grain: 'fact',
      reason: 'autoInject is reflect: explicit reflection stays on the lane path',
    }
  }
  const grain = base.grain
  const channels = grain === 'fact' ? ['recall', 'pages'] : ['pages', 'recall']
  const reason = grain === 'fact'
    ? 'fact question: recall details first, pages as ancestor context when budget remains'
    : grain === 'summary'
      ? 'summary question: pages first, leaf recall as a safety net when budget remains'
      : 'relation question: pages and recall together, leaf recall kept so a wrong topic cannot hide evidence'
  return {
    ...base,
    action: 'hierarchy',
    grain,
    channels,
    reason,
    recallBudget: recallBudgetFor(grain, budgetTokens, readAhead),
  }
}

/**
 * Summary questions keep the leaf recall, but at half the configured budget
 * once that half is at least 400 tokens. A smaller configured budget is left
 * alone. Fact and relation questions keep the full recall budget.
 *
 * @param {string} grain
 * @param {number} full
 * @returns {number}
 */
function recallBudgetFor(grain, full, readAhead = false) {
  // Read-ahead: a fact question may read more than it can inject (bounded by
  // READ_AHEAD_CAP), because the compiler chooses what reaches the model. The
  // hard needle probe showed a generic question losing its single profile fact
  // among sixty near-duplicate notes at the inject-sized read; doubling the read
  // recovered one of three tasks, so this stays opt-in (default off).
  if (readAhead && grain === 'fact') return Math.min(READ_AHEAD_CAP, full * 2)
  if (grain !== 'summary') return full
  const halved = Math.trunc(full / 2)
  if (halved < 400) return full
  return halved
}

/**
 * Walk a Hindsight `/pages/tree` payload into pages with parent links.
 *
 * Folders stay in the path and are not pages. A page's parent is the nearest
 * ancestor page, so a folder between them does not become a retrieval node.
 * Cycles are not expected; a repeated id keeps the first occurrence.
 *
 * @param {unknown} roots
 * @returns {Array<{id: string, name: string, path: string, parentId: string | null, description: string, stale: boolean}>}
 */
export function indexPageTree(roots) {
  const pages = []
  const seen = new Set()
  const walk = (nodes, parentPageId, prefix) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      const rawId = node.id ?? node.page_id ?? node.pageId ?? node.slug ?? null
      const name = String(node.name ?? node.title ?? node.label ?? rawId ?? '').trim()
      const path = prefix && name ? `${prefix}/${name}` : (name || prefix)
      const children = Array.isArray(node.children)
        ? node.children
        : Array.isArray(node.nodes)
          ? node.nodes
          : Array.isArray(node.pages)
            ? node.pages
            : null
      const isFolder = node.kind === 'folder' || node.type === 'folder'
      const isPage = rawId != null && rawId !== '' && !isFolder
      const id = isPage ? String(rawId) : ''
      if (isPage && !seen.has(id)) {
        seen.add(id)
        pages.push({
          id,
          name: name || id,
          path: path || id,
          parentId: parentPageId,
          description: typeof node.description === 'string' ? node.description : '',
          stale: staleFlag(node.is_stale) || staleFlag(node.isStale),
        })
      }
      if (children) walk(children, isPage ? id : parentPageId, isFolder || isPage ? path : prefix)
    }
  }
  walk(Array.isArray(roots) ? roots : [], null, '')
  return pages
}

/**
 * Add ancestor pages, and a few children or siblings, around search hits.
 *
 * Seeds stay in their original order and are never dropped for being stale:
 * the search already returned them. Expansion refuses a stale neighbour, and
 * stops after `maxExtra` additions. Fact questions add children; summary and
 * relation questions add siblings. This uses the page tree the bank already
 * has. It does not search again.
 *
 * @param {object} input
 * @param {Array<object>} input.pages indexed pages
 * @param {Array<string>} input.hitIds
 * @param {'fact'|'summary'|'relation'} [input.grain]
 * @param {number} [input.maxExtra]
 * @returns {{seeds: string[], expanded: string[], order: string[]}}
 */
export function expandPageHits({ pages, hitIds, grain = 'fact', maxExtra = 4 } = {}) {
  const list = Array.isArray(pages) ? pages : []
  const byId = new Map(list.map((page) => [page.id, page]))
  const seeds = []
  const seen = new Set()
  for (const hit of Array.isArray(hitIds) ? hitIds : []) {
    const id = String(hit ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    seeds.push(id)
  }
  const expanded = []
  const limit = Number.isFinite(Number(maxExtra)) && Number(maxExtra) > 0 ? Math.trunc(Number(maxExtra)) : 0
  const add = (id) => {
    if (!id || seen.has(id) || expanded.length >= limit) return false
    const page = byId.get(id)
    if (!page || page.stale) return false
    seen.add(id)
    expanded.push(id)
    return true
  }
  for (const seed of seeds) {
    let cursor = byId.get(seed)?.parentId ?? null
    const guard = new Set()
    let depth = 0
    while (cursor && depth < DEFAULT_MAX_ANCESTOR_DEPTH && !guard.has(cursor)) {
      guard.add(cursor)
      add(cursor)
      cursor = byId.get(cursor)?.parentId ?? null
      depth += 1
    }
  }
  const wantChildren = grain === 'fact'
  for (const seed of seeds) {
    let added = 0
    const parentId = byId.get(seed)?.parentId ?? null
    for (const page of list) {
      if (page.stale || page.id === seed) continue
      const match = wantChildren ? page.parentId === seed : parentId != null && page.parentId === parentId
      if (!match) continue
      if (add(page.id)) added += 1
      if (added >= 2) break
    }
  }
  return { seeds, expanded, order: [...seeds, ...expanded] }
}

/**
 * Drop expanded pages whose version or acl does not match a seed that reached them.
 *
 * The page tree does not carry those tags, so this runs after the body is
 * read. Seeds stay even when the tag differs: search already returned them.
 * A missing tag matches only a missing tag. A page with no related seed is
 * dropped.
 *
 * @param {Array<object | null>} items
 * @param {Map<string, string | null>} parentIds
 * @returns {Array<object>}
 */
export function retainExpandedPages(items, parentIds) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean)
  const parents = parentIds instanceof Map ? parentIds : new Map()
  const parentOf = (id) => {
    const value = parents.get(String(id))
    return value == null || value === '' ? null : String(value)
  }
  const tag = (body) => ({
    version: firstMeta(body, /^version\s*[:：]\s*(\S+)/im) || null,
    acl: firstMeta(body, /^acl\s*[:：]\s*(\S+)/im) || null,
  })
  const seeds = list.filter((item) => item.expanded !== true && item.id != null)
  const allowed = new Set(seeds.map((item) => String(item.id)))
  const byId = new Map(list.filter((item) => item.id != null).map((item) => [String(item.id), item]))
  for (const seed of seeds) {
    const seedId = String(seed.id)
    const seedTag = tag(seed.body)
    let cursor = parentOf(seedId)
    const seen = new Set()
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      const page = byId.get(cursor)
      if (page?.expanded === true && sameConstraint(seedTag, tag(page.body))) allowed.add(cursor)
      cursor = parentOf(cursor)
    }
    const seedParent = parentOf(seedId)
    for (const item of list) {
      if (item.expanded !== true || item.id == null) continue
      const id = String(item.id)
      const named = item.relatedFrom != null && String(item.relatedFrom) === seedId
      const parentId = parentOf(id)
      const structural = parentId != null && (parentId === seedId || (seedParent != null && parentId === seedParent))
      if ((named || structural) && sameConstraint(seedTag, tag(item.body))) allowed.add(id)
    }
  }
  return list.filter((item) => item.expanded !== true || (item.id != null && allowed.has(String(item.id))))
}

/**
 * Page ids named by a seed's `关联：` or `related:` line and present in the tree.
 *
 * Names that are not an id, title, or path in the tree are ignored, so a
 * missing page is not fetched. Stale pages are left out. Only seeds name
 * targets; expansion does not crawl from an expanded page. The caller still
 * has to drop a target whose version or acl does not match the seed.
 *
 * @param {object} input
 * @param {Array<object>} input.pages indexed pages
 * @param {Array<object | null>} input.items hydrated pages
 * @param {number} [input.limit]
 * @returns {Array<{id: string, fromId: string, name: string, path: string}>}
 */
export function planRelatedReads({ pages, items, limit = 2 } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((item) => item && item.expanded !== true && item.id != null)
  const tree = Array.isArray(pages) ? pages : []
  const byId = new Map(tree.map((page) => [String(page.id), page]))
  const byName = new Map()
  for (const page of tree) {
    if (page.name) byName.set(String(page.name), page)
    if (page.path) byName.set(String(page.path), page)
  }
  const present = new Set((Array.isArray(items) ? items : []).filter((item) => item?.id != null).map((item) => String(item.id)))
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : 0
  const planned = []
  const seen = new Set()
  for (const item of list) {
    const lines = String(item.body ?? '').split('\n').map((part) => part.trim())
    for (const line of lines) {
      const match = /^(?:related(?:_ids)?|关联)\s*[:：]\s*(.+)$/i.exec(line)
      if (!match) continue
      for (const name of splitIdList(match[1])) {
        const page = byId.get(name) || byName.get(name)
        if (!page || page.stale || present.has(String(page.id)) || seen.has(String(page.id))) continue
        seen.add(String(page.id))
        planned.push({
          id: String(page.id),
          fromId: String(item.id),
          name: page.name || String(page.id),
          path: page.path || '',
        })
        if (planned.length >= cap) return planned
      }
    }
  }
  return planned
}

/**
 * Hang recall bullets on the page they actually overlap, and keep the rest.
 *
 * A bullet with no lexical overlap stays under `未挂接证据` so a wrong page
 * cannot hide a fact. Pages that are already a recall fallback are not treated
 * as a tree. One side being empty returns the other side unchanged.
 *
 * @param {object} [input]
 * @param {string | null} [input.pagesText]
 * @param {string | null} [input.recallText]
 * @returns {{text: string | null, attached: number, unattached: number}}
 */
/**
 * One plain line from a parent page, for the child section.
 *
 * Headings, path lines, and version or acl tags are skipped, so a parent
 * summary is not a copy of its metadata. The line is capped so a long parent
 * is not pasted onto every child.
 *
 * @param {string} body
 * @param {number} [limit]
 * @returns {string}
 */
export function parentContextLine(body, limit = 160) {
  const line = stripFrontmatter(body)
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part
      && !part.startsWith('#')
      && !/^(?:路径|上级|证据|过期|命中)\s*[:：]/.test(part)
      && !METADATA_LINE.test(part))
  if (!line) return ''
  const cap = Number.isFinite(Number(limit)) && Number(limit) >= 16 ? Math.trunc(Number(limit)) : 160
  if (line.length <= cap) return line
  return `${line.slice(0, cap - 1)}…`
}

/**
 * Drop a leading YAML frontmatter block from a page body.
 *
 * Hindsight pages carry `id`/`type`/`title`/`description`/`timestamp` above a
 * `---` fence. That block is bookkeeping, not memory: it spends budget and its
 * `---` line used to become a child's `上级：`. Only a block that opens the body
 * and closes within a sane number of lines is removed; anything else is left
 * exactly as it was.
 *
 * @param {string} body
 * @returns {string}
 */
export function stripFrontmatter(body) {
  const text = String(body ?? '')
  const lines = text.split('\n')
  if (!/^---\s*$/.test(lines[0] ?? '')) return text
  const close = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line))
  if (close === -1 || close > 80) return text
  return lines.slice(close + 1).join('\n').replace(/^[ \t]*\r?\n/, '')
}

/**
 * Attach a parent summary to items whose parent was already hydrated.
 *
 * No extra read. A missing parent, or a parent with no plain line, leaves the
 * item unchanged.
 *
 * @param {Array<object | null>} items
 * @param {Map<string, string | null>} parentIds page id to parent page id
 * @returns {Array<object | null>}
 */
export function annotateParentContext(items, parentIds) {
  const list = Array.isArray(items) ? items : []
  const byId = new Map()
  for (const item of list) {
    if (item?.id != null) byId.set(String(item.id), item)
  }
  const parents = parentIds instanceof Map ? parentIds : new Map()
  return list.map((item) => {
    if (!item) return item
    const parentId = parents.get(String(item.id)) ?? null
    const parent = parentId ? byId.get(String(parentId)) : null
    const summary = parent ? parentContextLine(parent.body) : ''
    if (!summary) return item
    return { ...item, parentId, parentSummary: summary }
  })
}

/**
 * Render hierarchy page sections.
 *
 * Seeds stay ahead of expanded pages, so a tight ceiling keeps the hit and
 * can drop its parent. A later section that does not fit is skipped, not a
 * reason to stop. Sections are measured without `上级：`, so that stand-in
 * line cannot crowd out a parent that would otherwise fit. The line is added
 * only for a kept page whose parent was not kept, and only while it fits.
 *
 * @param {Array<object | null>} items
 * @param {number} charCeiling
 * @returns {string[]}
 */
export function composeHierarchySections(items, charCeiling) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean)
  const ceiling = Number.isFinite(Number(charCeiling)) ? Number(charCeiling) : Infinity
  const fitting = []
  let chars = 0
  for (const item of list) {
    const section = hierarchySection(item, false)
    if (fitting.length > 0 && chars + section.length > ceiling) continue
    fitting.push(item)
    chars += section.length + 2
  }
  const ids = new Set(fitting.map((item) => String(item.id)))
  const rendered = []
  let used = 0
  for (const item of fitting) {
    const parentKept = Boolean(item.parentId && ids.has(String(item.parentId)))
    const withLine = hierarchySection(item, !parentKept)
    const bare = hierarchySection(item, false)
    const onlyPage = rendered.length === 0 && fitting.length === 1
    const section = !parentKept && item.parentSummary && (onlyPage || used + withLine.length <= ceiling)
      ? withLine
      : bare
    rendered.push(section)
    used += section.length + 2
  }
  return rendered
}

function hierarchySection(item, includeParent) {
  const path = item.path ? `路径：${item.path}\n\n` : ''
  const parent = includeParent && item.parentSummary ? `上级：${item.parentSummary}\n\n` : ''
  const stale = item.stale ? '过期：是\n\n' : ''
  // The bank's own search already ranked this page with its embedding index.
  // The marker carries that fact to the compiler without reaching the model.
  const hit = item.hit === true ? '命中：是\n\n' : ''
  // The bank's own search score, when it has one, rides along as a control line so
  // the compiler can weight a page by its real relevance instead of a flat prior.
  const score = item.hit === true && Number.isFinite(Number(item.score))
    ? `打分：${clamp01(Number(item.score)).toFixed(3)}\n\n`
    : ''
  const body = demoteBodyHeadings(stripDuplicateTitle(stripFrontmatter(item.body), item.title))
  return `## ${item.title} (pageId: ${item.id})\n\n${path}${hit}${score}${parent}${stale}${body}`
}

/**
 * Push the body's own headings one level down.
 *
 * The section heading is `##`. A page body that also opens `##` sections would
 * otherwise close the page and become a sibling root, so the page title and its
 * `pageId` would hang above nothing. Demoting keeps every body section inside
 * the page it came from. Only real heading blocks are touched, so a `#` line
 * inside a code fence is left alone.
 *
 * @param {string} body
 * @returns {string}
 */
function demoteBodyHeadings(body) {
  const text = String(body ?? '')
  if (!text.trim()) return text
  const blocks = splitBlocks(text)
  let changed = false
  const demoted = blocks.map((block) => {
    if (!blockHeading(block)) return block
    changed = true
    const line = `#${block}`
    // A demoted `# Title (pageId: …)` would land on the exact shape this
    // compiler writes for a page, and fusion would take it for a new section —
    // a body could detach its own page's evidence and invent a `pageId` in the
    // footer. One more level keeps it inside the page it came from.
    return PAGE_HEADING_SHAPE.test(line) ? `#${line}` : line
  })
  return changed ? demoted.join('\n\n') : text
}

/**
 * The heading this compiler writes for a page section.
 *
 * The id is matched greedily to the last closing paren: an id is opaque, and one
 * that contains a parenthesis must not cost the page its search prior.
 */
const PAGE_HEADING_SHAPE = /^## .+\(pageId: .+\)\s*$/

/** Evidence admission rankings. `overlap` is the shipped behaviour. */
export const EVIDENCE_RANK_OVERLAP = 'overlap'
export const EVIDENCE_RANK_IDF = 'idf'
export const EVIDENCE_RANK_SEMANTIC = 'semantic'
export const EVIDENCE_RANKS = [EVIDENCE_RANK_OVERLAP, EVIDENCE_RANK_IDF, EVIDENCE_RANK_SEMANTIC]

/** Ceiling for the reserved evidence share (`hierarchyEvidenceFloorPct`). */
export const MAX_EVIDENCE_FLOOR_PCT = 60

function evidenceReserveFor(budget, pct, hasEvidence) {
  if (!hasEvidence) return 0
  const percent = Number.isFinite(pct) ? Math.min(MAX_EVIDENCE_FLOOR_PCT, Math.max(0, pct)) : 0
  if (percent <= 0) return 0
  return Math.min(budget, Math.round((budget * percent) / 100))
}

/** A heading title that ends with the page id this compiler appends. */
const PAGE_ID_SUFFIX = /\(pageId: .+\)\s*$/

/**
 * Drop a body heading that only repeats the section title.
 *
 * A real page opens with `# Key Decisions — dsh-hindsight-tuner` under the
 * section `## Key Decisions`. That H1 outranks the section heading, so the
 * body would hang under a second root and the `pageId` / path would be left on
 * a heading with no content.
 *
 * @param {string} body
 * @param {string} title
 * @returns {string}
 */
function stripDuplicateTitle(body, title) {
  const lines = String(body ?? '').split('\n')
  const first = lines.findIndex((line) => line.trim() !== '')
  if (first === -1) return body
  const match = /^#\s+(.+)$/.exec(lines[first].trim())
  if (!match || !sameTitle(match[1], title)) return body
  lines.splice(first, 1)
  return lines.join('\n').replace(/^[ \t]*\r?\n/, '')
}

function sameTitle(left, right) {
  const norm = (value) => String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  const a = norm(left)
  const b = norm(right)
  if (!a || !b) return false
  if (a === b) return true
  // `Key Decisions — dsh-hindsight-tuner` is the same page as `Key Decisions`.
  return a.startsWith(b) && /^[\s—–-]/.test(a.slice(b.length))
}

function normalizeInlineSpaces(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export function fuseHierarchyChannels({ pagesText = '', recallText = '' } = {}) {
  const pages = String(pagesText ?? '').trim()
  const recall = String(recallText ?? '').trim()
  if (!pages && !recall) return { text: null, attached: 0, unattached: 0, deduped: 0 }
  if (!pages) return { text: recall, attached: 0, unattached: 0, deduped: 0 }
  if (!recall) return { text: pages, attached: 0, unattached: 0, deduped: 0 }
  const sections = pageSections(pages)
  const bullets = recallBullets(recall)
  if (sections.length === 0 || bullets.length === 0) {
    return { text: `${pages}\n\n${recall}`, attached: 0, unattached: bullets.length, deduped: 0 }
  }
  const prepared = sections.map((section) => {
    const haystack = `${section.title}\n${section.body}`
    return {
      section,
      haystack,
      target: prepareMatchTarget(haystack),
      depth: section.body.match(/^路径：[^\n]*/m)?.[0].split('/').length ?? 1,
      normalized: null,
    }
  })
  const buckets = sections.map(() => [])
  const attachedAt = new Set()
  let deduped = 0
  for (let index = 0; index < bullets.length; index += 1) {
    const bullet = bullets[index]
    // The semantic score marker is metadata, not text: compare without it.
    const bare = stripEvidenceScoreMarkers(bullet).trim()
    const matcher = createMatcher(bare)
    let best = -1
    let bestScore = 0
    let bestDepth = -1
    for (let sectionIndex = 0; sectionIndex < prepared.length; sectionIndex += 1) {
      const entry = prepared[sectionIndex]
      const score = matcher.prepared(entry.target)
      const depth = entry.depth
      if (score > bestScore || (score === bestScore && score > 0 && depth > bestDepth)) {
        best = sectionIndex
        bestScore = score
        bestDepth = depth
      }
    }
    if (best >= 0 && bestScore > 0) {
      // The page may already carry this sentence word for word. Paying the
      // same text twice buys nothing, so the bullet is covered, not repeated.
      if (alreadyInPage(prepared[best], bare)) {
        attachedAt.add(index)
        deduped += 1
        continue
      }
      buckets[best].push(bullet)
      attachedAt.add(index)
    }
  }
  const rendered = sections.map((section, index) => {
    const lines = buckets[index]
    if (lines.length === 0) return section.raw
    // One block per bullet: a single multi-line block is split by the block
    // reader on long lines, and every line after the first then loses the
    // `证据：` prefix and is read as ordinary prose.
    const evidence = lines
      .map((line) => `证据：${String(line).replace(/^-+\s*/, '')}`)
      .join('\n\n')
    // Put the evidence under the page heading, but after the control lines the
    // composer wrote there: `路径：`, `命中：`, `上级：`, `过期：` are only honoured
    // while nothing else sits under the heading, so evidence must not come
    // first. It is still ahead of the body, so it belongs to the page and not to
    // whichever subsection happens to be last.
    const blocks = section.raw.split(/\r?\n\r?\n/)
    let insertAt = 1
    while (insertAt < blocks.length && /^(?:路径|命中|上级|过期)\s*[:：]/.test(blocks[insertAt].trim())) {
      insertAt += 1
    }
    return [...blocks.slice(0, insertAt), evidence, ...blocks.slice(insertAt)].join('\n\n')
  }).join('\n\n')
  const leftover = bullets.filter((_, index) => !attachedAt.has(index))
  const text = leftover.length === 0
    ? rendered
    : `${rendered}\n\n## 未挂接证据\n\n${leftover.join('\n')}`
  return { text, attached: attachedAt.size, unattached: leftover.length, deduped }
}

/** A recall bullet repeats the page when its own words are already in that page. */
function alreadyInPage(preparedSection, bullet) {
  const line = normalizeInlineSpaces(bullet).replace(/^-\s*/, '').replace(/^\[[^\]]{1,24}\]\s*/, '')
  // Short fragments match too easily to call a repeat.
  if (line.length < 8) return false
  preparedSection.normalized ??= normalizeInlineSpaces(preparedSection.haystack)
  return preparedSection.normalized.includes(line)
}

function pageSections(text) {
  if (/^## Hindsight recalled memories\s*\r?$/m.test(text) && !/^## .+ \(pageId:/m.test(text)) return []
  // A page is `## Title (pageId: id)`. A heading inside a page body is not a
  // second page: matching against it would attach a page's evidence to
  // whichever subsection happens to overlap, and split the page's text.
  const pageMarks = [...text.matchAll(/^## .+ \(pageId: .+\)\r?$/gm)]
  const marks = pageMarks.length > 0 ? pageMarks : [...text.matchAll(/^## .+\r?$/gm)]
  return marks.map((mark, index) => {
    const start = mark.index
    const end = index + 1 < marks.length ? marks[index + 1].index : text.length
    const raw = text.slice(start, end).trim()
    const headingLine = mark[0].trim()
    const title = headingLine.replace(/^##\s+/, '').replace(/\s+\(pageId:.*\)$/, '').trim()
    return { raw, title, body: raw.slice(mark[0].length).trim() }
  })
}

function recallBullets(text) {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('- '))
}

function positiveBudget(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.trunc(number)
}

/**
 * Fact, unless the turn explicitly asks for a summary or a relationship.
 * A question that both summarizes and asks for a concrete fact stays a fact
 * question. A relationship cue wins over both.
 *
 * @param {string} text current turn, not the recall
 * @returns {'fact'|'summary'|'relation'}
 */
export function classifyQueryGrain(text) {
  const source = String(text ?? '')
  if (RELATION_CUE.test(source)) return 'relation'
  if (SUMMARY_CUE.test(source) && !FACT_CUE.test(source)) return 'summary'
  return 'fact'
}

/**
 * Component weights for a grain. A partial override replaces only the keys it
 * sets; unknown keys and non-finite numbers are ignored so a bad call cannot
 * change a component by accident. Values are clamped to 0..5 (same window as
 * utility weights) and the result is not renormalized: these are query-side
 * coefficients, not a probability distribution the caller must already have
 * normalized. The semantic term is clamped to 0..1 later.
 *
 * @param {'fact'|'summary'|'relation'} grain
 * @param {object} [override]
 * @returns {Readonly<Record<string, number>>}
 */
export function componentWeightsFor(grain, override) {
  const baseGrain = QUERY_GRAINS.includes(grain) ? grain : 'fact'
  const weights = { ...DEFAULT_COMPONENT_WEIGHTS[baseGrain] }
  if (isPlainObject(override)) {
    for (const key of COMPONENT_KEYS) {
      const value = override[key]
      if (typeof value === 'number' && Number.isFinite(value)) weights[key] = clamp(value, 0, 5)
    }
  }
  return Object.freeze(weights)
}

function jointWeightsFor(override) {
  const weights = { ...DEFAULT_JOINT_WEIGHTS }
  if (isPlainObject(override)) {
    for (const key of Object.keys(DEFAULT_JOINT_WEIGHTS)) {
      const value = override[key]
      if (typeof value === 'number' && Number.isFinite(value)) weights[key] = clamp(value, 0, 5)
    }
  }
  return Object.freeze(weights)
}

function cleanId(value) {
  const text = String(value ?? '').trim()
  return text.length > 0 ? text.slice(0, 200) : ''
}

function uniqueIds(values) {
  const out = []
  const seen = new Set()
  const list = Array.isArray(values) ? values : []
  for (const value of list) {
    const id = cleanId(value)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

function splitIdList(value) {
  return uniqueIds(String(value ?? '').split(/[,，;；|]/))
}

function firstMeta(text, pattern) {
  const match = pattern.exec(String(text ?? ''))
  return match ? match[1].trim() : ''
}

function displayBody(text) {
  const raw = String(text ?? '')
  if (!METADATA_LINE_MULTI.test(raw)) return raw.trim()
  return raw
    .split('\n')
    .filter((line) => !METADATA_LINE.test(line.trim()))
    .join('\n')
    .trim()
}

/**
 * Version and acl are equality constraints, not soft features. Null matches
 * only null: a node that forgot its acl is not readable from a node that has one.
 *
 * @param {{version?: unknown, acl?: unknown}} left
 * @param {{version?: unknown, acl?: unknown}} right
 * @returns {boolean}
 */
export function sameConstraint(left, right) {
  const version = (value) => (value == null || value === '' ? null : String(value))
  const acl = (value) => (value == null || value === '' ? null : String(value))
  return version(left?.version) === version(right?.version) && acl(left?.acl) === acl(right?.acl)
}

function suppliedComponent(scores, key) {
  if (!isPlainObject(scores)) return null
  const value = scores[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return clamp01(value)
}

function lexical(matcher, text) {
  const source = String(text ?? '').trim()
  if (!source) return 0
  return matcher(source)
}

/**
 * Build nodes from markdown headings. A heading owns the blocks under it until
 * the next heading of the same or higher level, which is the same parent stack
 * `annotateHeadings` already uses for the budgeted and utility views.
 *
 * @param {string} text
 * @returns {Array<object>}
 */
export function nodesFromMarkdown(text) {
  const blocks = splitBlocks(String(text ?? ''))
  const entries = blocks.map((block, index) => ({ index, block }))
  annotateHeadings(entries)
  const nodes = entries.map((entry) => {
    const heading = entry.heading ?? blockHeading(entry.block)
    const hasMeta = METADATA_LINE_MULTI.test(entry.block)
    const body = hasMeta ? displayBody(entry.block) : entry.block.trim()
    const bTitle = heading ? '' : bodyTitle(body)
    const title = heading?.title || bTitle || `block-${entry.index}`
    const related = hasMeta ? splitIdList(firstMeta(entry.block, RELATED_META)) : []
    const versionText = hasMeta ? firstMeta(entry.block, VERSION_META) : ''
    const acl = hasMeta ? firstMeta(entry.block, ACL_META) : ''
    return {
      nodeId: `block-${entry.index}`,
      index: entry.index,
      level: heading?.level ?? 0,
      title,
      text: entry.block,
      body,
      bare: Boolean(heading?.bare),
      heading: Boolean(heading),
      parentId: entry.parentHeadingIdx == null ? null : `block-${entry.parentHeadingIdx}`,
      ancestorIds: [],
      childIds: [],
      relatedIds: related,
      path: '',
      summary: heading ? title : bTitle || title,
      sourceIds: evidenceHints(entry.block),
      version: versionText || null,
      acl: acl || null,
      scores: null,
      freshness: 0,
      // A `过期：是` line is a control line, not content: folding decides
      // whether it sits where this compiler writes it.
      stale: false,
    }
  })
  return propagateHit(foldUnattached(propagateStale(foldStructural(linkNodes(nodes)))))
}

/**
 * Give a search hit's blocks the same prior as the page it came from.
 *
 * The marker lands on the heading, and a heading is scaffolding: it is never a
 * seed on its own. Its blocks are what the model reads, so they inherit the
 * prior. Sub-pages of a hit page inherit it too.
 *
 * @param {Array<object>} nodes
 * @returns {Array<object>}
 */
function propagateHit(nodes) {
  const byId = indexById(nodes)
  const hitIds = new Set()
  for (const node of nodes) if (node.hit) hitIds.add(node.nodeId)
  if (hitIds.size === 0) return nodes
  for (const node of nodes) {
    if (node.hit) continue
    if (node.ancestorIds.some((id) => hitIds.has(id) || byId.get(id)?.hit === true)) {
      node.hit = true
      // Mark the copy: only the hit page owns `hitScore`. A descendant must
      // take the decayed inherited prior, not the default full-strength one.
      node.hitInherited = true
    }
  }
  return nodes
}

/**
 * A short label for a block that has no heading.
 *
 * A page body is mostly paragraphs, and using a whole paragraph as a node
 * title puts hundreds of characters into the label and the path. The body
 * still carries the full text; only the label is capped.
 *
 * @param {string} text
 * @returns {string}
 */
function bodyTitle(text) {
  const raw = String(text ?? '')
  const nl = raw.indexOf('\n')
  const first = nl === -1 ? raw : raw.slice(0, nl)
  const line = first.replace(/^#+\s*/, '').trim() || ''
  if (line.length <= BODY_TITLE_CAP) return line
  return `${line.slice(0, BODY_TITLE_CAP - 1)}…`
}

export function normalizeHierarchyNodes(input) {
  if (!Array.isArray(input)) return []
  const nodes = []
  const seen = new Set()
  input.forEach((raw, index) => {
    if (!isPlainObject(raw)) return
    const nodeId = cleanId(raw.nodeId ?? raw.id) || `node-${index}`
    if (seen.has(nodeId)) return
    seen.add(nodeId)
    const title = String(raw.title ?? nodeId).trim() || nodeId
    const text = String(raw.text ?? raw.summary ?? title)
    const summary = String(raw.summary ?? '').trim() || displayBody(text).split('\n')[0]?.trim() || title
    const freshness = typeof raw.freshness === 'number' && Number.isFinite(raw.freshness) ? clamp01(raw.freshness) : 0
    nodes.push({
      nodeId,
      index,
      level: Number.isFinite(Number(raw.level)) ? Math.max(1, Math.trunc(Number(raw.level))) : 0,
      title,
      text,
      body: displayBody(text),
      bare: String(text ?? '').trim().length === 0,
      heading: false,
      parentId: cleanId(raw.parentId) || null,
      ancestorIds: uniqueIds(raw.ancestorIds),
      childIds: uniqueIds(raw.childIds),
      relatedIds: uniqueIds(raw.relatedIds),
      path: String(raw.path ?? '').trim(),
      summary,
      sourceIds: uniqueIds(raw.sourceIds),
      version: raw.version == null || raw.version === '' ? null : raw.version,
      acl: raw.acl == null || raw.acl === '' ? null : String(raw.acl),
      scores: isPlainObject(raw.scores) ? raw.scores : null,
      freshness,
      stale: raw.stale === true || staleMarker(text),
      hit: raw.hit === true,
    })
  })
  return linkNodes(nodes)
}

/**
 * Fill parent, children, ancestors and path. Cycles and missing parents stop
 * the walk; they do not throw. Explicit `ancestorIds` are kept only as a
 * fallback when `parentId` does not form a chain.
 *
 * @param {Array<object>} nodes
 * @returns {Array<object>}
 */
function indexById(nodes) {
  const map = new Map()
  for (let i = 0; i < nodes.length; i += 1) map.set(nodes[i].nodeId, nodes[i])
  return map
}

export function linkNodes(nodes) {
  const byId = indexById(nodes)
  const byTitle = new Map()
  for (const node of nodes) {
    if (!byTitle.has(node.title)) byTitle.set(node.title, node.nodeId)
  }
  for (const node of nodes) {
    // A markdown recall has no stable ids, so `关联：标题` resolves by title.
    // An id that matches neither an id nor a title is dropped.
    if (node.relatedIds.length > 0) {
      node.relatedIds = uniqueIds(node.relatedIds.map((id) => {
        if (id === node.nodeId) return ''
        if (byId.has(id)) return id
        const titled = byTitle.get(id)
        return titled && titled !== node.nodeId ? titled : ''
      }))
    }
    if (!node.parentId && node.ancestorIds.length > 0) {
      const nearest = node.ancestorIds[node.ancestorIds.length - 1]
      if (nearest !== node.nodeId && byId.has(nearest)) node.parentId = nearest
    }
    if (node.parentId === node.nodeId || !byId.has(node.parentId)) node.parentId = null
  }
  for (const node of nodes) node.childIds = []
  for (const node of nodes) {
    if (node.parentId) byId.get(node.parentId).childIds.push(node.nodeId)
  }
  for (const node of nodes) {
    const chain = []
    let cursor = node.parentId
    while (cursor && chain.length < 16 && !chain.includes(cursor)) {
      chain.push(cursor)
      cursor = byId.get(cursor)?.parentId ?? null
    }
    if (chain.length === 0 && node.ancestorIds.length > 0) {
      node.ancestorIds = node.ancestorIds.filter((id) => byId.has(id) && id !== node.nodeId)
    } else {
      node.ancestorIds = chain.reverse()
    }
    // Paths are structure. A paragraph is content, so it inherits its heading's
    // path instead of appending its own sentence to it.
    if (!node.path) {
      const titles = []
      for (const id of node.ancestorIds) {
        const ancestor = byId.get(id)
        if (ancestor?.heading) titles.push(ancestor.title)
      }
      if (node.heading) titles.push(node.title)
      node.path = titles.join('/')
    }
    if (!node.level) node.level = node.ancestorIds.length + 1
  }
  return nodes
}

function normalizeLexical(nodes, key, rawOf) {
  let max = 0
  const raw = nodes.map((node) => {
    if (suppliedComponent(node.scores, key) != null) return null
    const value = Math.max(0, rawOf(node))
    if (value > max) max = value
    return value
  })
  nodes.forEach((node, index) => {
    const supplied = suppliedComponent(node.scores, key)
    node.components[key] = supplied != null ? supplied : (max > 0 ? clamp01(raw[index] / max) : 0)
  })
}

function ancestorChain(node, byId) {
  const chain = []
  let cursor = node.parentId
  while (cursor) {
    const parent = byId.get(cursor)
    if (!parent || chain.includes(parent)) break
    chain.push(parent)
    cursor = parent.parentId
  }
  return chain
}

/**
 * Score every node. Parent and graph terms read other nodes' semantic scores,
 * so those are computed first. Redundancy is not included: it depends on which
 * nodes have already been selected.
 *
 * @param {object} options
 * @param {Array<object>} options.nodes linked nodes
 * @param {string} [options.contextText]
 * @param {'fact'|'summary'|'relation'} [options.grain]
 * @param {object} [options.componentWeights]
 * @param {object} [options.jointWeights]
 * @param {number} [options.parentDecay]
 * @param {number} [options.maxAncestorDepth]
 * @returns {Array<object>}
 */
export function scoreHierarchyNodes({
  nodes,
  contextText = '',
  grain,
  componentWeights,
  jointWeights,
  parentDecay = DEFAULT_PARENT_DECAY,
  maxAncestorDepth = DEFAULT_MAX_ANCESTOR_DEPTH,
  matcher: suppliedMatcher,
  hintsCache = null,
} = {}) {
  const list = Array.isArray(nodes) ? nodes : []
  const resolvedGrain = grain && QUERY_GRAINS.includes(grain) ? grain : classifyQueryGrain(contextText)
  const components = componentWeightsFor(resolvedGrain, componentWeights)
  const joint = jointWeightsFor(jointWeights)
  const rho = typeof parentDecay === 'number' && parentDecay > 0 && parentDecay <= 1 ? parentDecay : DEFAULT_PARENT_DECAY
  const depthCap = Number.isFinite(Number(maxAncestorDepth)) && Number(maxAncestorDepth) > 0
    ? Math.trunc(Number(maxAncestorDepth))
    : DEFAULT_MAX_ANCESTOR_DEPTH
  const matcher = suppliedMatcher ?? createMatcher(contextText)
  const byId = indexById(list)
  for (const node of list) node.components = { content: 0, path: 0, summary: 0, context: 0 }
  const lexicalCache = new Map()
  const lexicalCached = (text) => {
    const source = String(text ?? '').trim()
    if (!source) return 0
    let cached = lexicalCache.get(source)
    if (cached === undefined) {
      cached = matcher(source)
      lexicalCache.set(source, cached)
    }
    return cached
  }
  // Evidence lines are this page's own content. Without them a page whose
  // body is unrelated but whose evidence answers the question would score zero
  // and be dropped, taking the evidence with it.
  normalizeLexical(list, 'content', (node) => {
    const baseText = node.body || node.text
    if (!node.evidenceLines || node.evidenceLines.length === 0) return lexicalCached(baseText)
    const evidenceText = node.evidenceLines.join('\n')
    return lexicalCached(baseText ? `${baseText}\n${evidenceText}` : evidenceText)
  })
  normalizeLexical(list, 'path', (node) => lexicalCached(`${node.path}\n${node.title}`))
  normalizeLexical(list, 'summary', (node) => lexicalCached(node.summary))
  // Context is the best linked neighbour. Computed after titles resolve, and
  // only for nodes that did not bring their own context similarity.
  const contextRaw = new Map()
  const relatedLexicalCache = new Map()
  for (const node of list) {
    if (suppliedComponent(node.scores, 'context') != null) continue
    let best = 0
    for (const id of node.relatedIds) {
      const related = byId.get(id)
      if (!related) continue
      let value = relatedLexicalCache.get(related.nodeId)
      if (value === undefined) {
        value = lexicalCached(`${related.title}\n${related.summary}`)
        relatedLexicalCache.set(related.nodeId, value)
      }
      if (value > best) best = value
    }
    contextRaw.set(node.nodeId, best)
  }
  let contextMax = 0
  for (const value of contextRaw.values()) if (value > contextMax) contextMax = value
  for (const node of list) {
    const supplied = suppliedComponent(node.scores, 'context')
    if (supplied != null) node.components.context = supplied
    else node.components.context = contextMax > 0 ? clamp01(contextRaw.get(node.nodeId) / contextMax) : 0
    node.semantic = clamp01(
      components.content * node.components.content
      + components.path * node.components.path
      + components.summary * node.components.summary
      + components.context * node.components.context,
    )
    // The bank already ranked this page for this query with its own embedding
    // index. Zero lexical overlap does not cancel that: a Chinese question over
    // an English page would otherwise drop a hit the server called relevant.
    if (node.hit && node.hitInherited !== true) {
      const score = Number.isFinite(node.hitScore) ? clamp01(node.hitScore) : 1
      node.semantic = Math.max(node.semantic, HIT_SEMANTIC_FLOOR * score)
    }
    // A page the bank called relevant should not lose its paragraphs to a
    // language gap: descendants inherit part of the page's prior.
    let inherited = 0
    for (const ancestorId of node.ancestorIds) {
      const ancestor = byId.get(ancestorId)
      if (!ancestor?.hit || ancestor.hitInherited === true) continue
      const score = Number.isFinite(ancestor.hitScore) ? clamp01(ancestor.hitScore) : 1
      inherited = Math.max(inherited, HIT_SEMANTIC_FLOOR * score * HIT_DESCENDANT_FACTOR)
    }
    if (inherited > 0) node.semantic = Math.max(node.semantic, inherited)
  }
  let maxLevel = 1
  for (const node of list) if (node.level > maxLevel) maxLevel = node.level
  for (const node of list) {
    let childCount = 0
    let hotCount = 0
    for (let i = 0; i < node.childIds.length; i += 1) {
      const child = byId.get(node.childIds[i])
      if (!child) continue
      childCount += 1
      if (child.semantic >= CHILD_SUPPORT_MIN_SEMANTIC) hotCount += 1
    }
    node.support = hotCount >= CHILD_SUPPORT_MIN_COUNT ? clamp01(hotCount / childCount) : 0
    const depth = maxLevel <= 1 ? 1 : (node.level - 1) / (maxLevel - 1)
    const levelPreference = resolvedGrain === 'summary' ? 1 - depth : (resolvedGrain === 'relation' ? 0.5 : depth)
    node.hierarchy = clamp01(levelPreference)
    const chain = ancestorChain(node, byId)
    let weighted = 0
    let denom = 0
    for (let index = 0; index < chain.length && index < depthCap; index += 1) {
      const weight = rho ** (index + 1)
      weighted += weight * chain[index].semantic
      denom += weight
    }
    node.parentScore = denom > 0 ? clamp01(weighted / denom) : 0
    let graph = 0
    for (const id of node.relatedIds) {
      const related = byId.get(id)
      if (related && related.semantic > graph) graph = related.semantic
    }
    node.graphScore = graph
    const hints = node.sourceIds.length > 0
      ? []
      : (hintsCache?.get(node.text) ?? evidenceHints(node.text))
    node.evidence = node.sourceIds.length > 0 || hints.length > 0 ? 1 : 0
    // Folded evidence lines are this page's own facts. A page whose evidence
    // answers the turn outranks a page that only has prose, otherwise the leaf
    // facts are bought last, out of whatever the prose left over.
    if (node.evidence === 0 && (node.evidenceLines?.length ?? 0) > 0) {
      if (lexicalCached(node.evidenceLines.join('\n')) > 0) node.evidence = 1
    }
    node.needsVerify = node.evidence === 0 && needsEvidenceVerification(node.text, hints)
    node.joint = jointOf(node, 0, joint)
    node.grain = resolvedGrain
  }
  return list.map((node) => ({
    nodeId: node.nodeId,
    index: node.index,
    level: node.level,
    path: node.path,
    grain: node.grain,
    components: { ...node.components },
    semantic: node.semantic,
    hierarchy: node.hierarchy,
    parentScore: node.parentScore,
    graphScore: node.graphScore,
    support: node.support,
    evidence: node.evidence,
    freshness: node.freshness,
    joint: node.joint,
    componentWeights: { ...components },
  }))
}

function jointOf(node, redundancy, weights) {
  return weights.semantic * node.semantic
    + weights.hierarchy * node.hierarchy
    + weights.parent * node.parentScore
    + weights.graph * node.graphScore
    + weights.evidence * node.evidence
    + weights.freshness * node.freshness
    + weights.support * node.support
    - weights.redundancy * redundancy
    - (node.stale ? STALE_PENALTY : 0)
}

function staleMarker(text) {
  return /^过期\s*[:：]\s*是\s*$/m.test(String(text ?? ''))
}

/**
 * Path, stale, parent and evidence lines are properties of the heading, not
 * separate pages. Folding them back keeps the hierarchy view from dropping
 * the label when it rewrites the tree.
 *
 * @param {Array<object>} nodes
 * @returns {Array<object>}
 */
function foldStructural(nodes) {
  const byId = indexById(nodes)
  const drop = new Set()
  // A control line is ours only while nothing else has been written under the
  // heading yet. The composer emits path, hit, parent and stale before the body,
  // so a line that appears after real content is the content's own words.
  const contentStarted = new Set()
  for (const node of nodes) {
    if (node.heading) continue
    const line = String(node.body || '').trim()
    const parent = node.parentId ? byId.get(node.parentId) : null
    const isControl = /^(?:路径|过期|上级|命中|打分)\s*[:：]/.test(line)
    if (!parent?.heading || (!isControl && !/^证据\s*[:：]/.test(line))) {
      if (node.parentId) contentStarted.add(node.parentId)
      continue
    }
    if (isControl && contentStarted.has(parent.nodeId)) continue
    // Control lines are honoured only on the page heading this compiler writes.
    // On a subsection — or deeper in a body — they are the content's own words
    // and must not move the page's path, mark it stale or invent a parent.
    const pageHeading = PAGE_ID_SUFFIX.test(String(parent.title ?? ''))
    if (/^路径\s*[:：]/.test(line)) {
      const value = line.replace(/^路径\s*[:：]\s*/, '').trim()
      // The bank path is the one the page named. The heading stack is only a
      // fallback, and the first line wins so a later body line cannot move it.
      if (value && !parent.pathExplicit) {
        parent.stackPath = parent.stackPath || parent.path
        parent.path = value
        parent.pathExplicit = true
      }
    } else if (/^打分\s*[:：]\s*[0-9.]+\s*$/.test(line)) {
      // A page prior is the compiler's own line, like the hit marker: only on a
      // page heading and only before any content.
      if (pageHeading) {
        const value = Number(line.replace(/^打分\s*[:：]\s*/, ''))
        if (Number.isFinite(value)) parent.hitScore = clamp01(value)
      }
    } else if (/^命中\s*[:：]\s*是\s*$/.test(line)) {
      // Only the page heading this compiler writes carries the marker. A page
      // body that happens to quote the line — a document about this format, for
      // instance — must not mark its own subsection as a bank search hit.
      if (pageHeading) parent.hit = true
    } else if (/^过期\s*[:：]\s*是\s*$/.test(line)) {
      parent.stale = true
    } else if (/^上级\s*[:：]/.test(line)) {
      parent.parentLine = parent.parentLine || line
    } else if (/^证据\s*[:：]/.test(line)) {
      parent.evidenceLines = parent.evidenceLines ?? []
      parent.evidenceLines.push(...evidencePieces(line))
    }
    drop.add(node.nodeId)
  }
  if (drop.size === 0) return nodes
  const kept = nodes.filter((node) => !drop.has(node.nodeId))
  for (const node of kept) node.childIds = node.childIds.filter((id) => !drop.has(id))
  rebasePaths(kept)
  return kept
}

/**
 * Admit evidence bullets into the leftover budget.
 *
 * Overlap with the current question wins. A later short bullet can still
 * fit after a long one is skipped. Admitted lines are put back in page order.
 *
 * @param {Array<object>} kept
 * @param {number} room
 * @param {(text: string) => number} count
 * @param {(text: string, tokens?: number) => number} matcher
 */
/** Normalised identity of an evidence line, so the same fact is not admitted twice. */
/** Remove the recall semantic-score markers from a text (for fallback paths). */
export function stripEvidenceScoreMarkers(text) {
  return String(text ?? '').replace(/\s*‹s=[0-9.]+›/g, '')
}

export function evidenceKey(line) {
  return String(line ?? '')
    .toLowerCase()
    // Leading source tags: `[world]`, `[observation]`, `[experience]`.
    .replace(/^\s*\[[^\]]{1,40}\]\s*/, '')
    // Leading timestamps: `2026-11-29 05:40:` or `2026-11-29T05:40:00Z`.
    .replace(/^\s*\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?)?(?:z|[+-]\d{2}:?\d{2})?\s*[:：]?\s*/i, '')
    // Trailing provenance metadata that differs between two copies of a fact.
    .replace(/\s*\|\s*when:[^|]*/gi, '')
    .replace(/\s*\|\s*(?:involving|where):[^|]*/gi, '')
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[。.!！?？;；,，]+$/g, '')
    .trim()
}

/** Admission score for one evidence line under the optional ranking knobs. */
function evidenceScore(line, matcher, options = {}) {
  const cache = options.scoreCache
  if (cache?.has(line)) return cache.get(line)
  if (options.rank === EVIDENCE_RANK_SEMANTIC) {
    const semantic = options.semanticScores?.get(line)
    if (Number.isFinite(semantic)) {
      cache?.set(line, semantic)
      return semantic
    }
  }
  const rank = options.rank === EVIDENCE_RANK_IDF ? EVIDENCE_RANK_IDF : EVIDENCE_RANK_OVERLAP
  const base = rank === EVIDENCE_RANK_IDF ? idfScore(options.idf, line) : lexical(matcher, line)
  const score = options.negation === true && hasNegationCue(line, options.contextText ?? '', options.contextTerms)
    ? base * NEGATION_WEIGHT
    : base
  cache?.set(line, score)
  return score
}

function evidenceCost(line, count, options) {
  const cache = options?.costCache
  if (cache?.has(line)) return cache.get(line)
  const cost = Math.max(0, count(line))
  cache?.set(line, cost)
  return cost
}

/** Negation cues that turn a matched line into a denials of the fact it repeats. */
export const NEGATION_MARKERS = Object.freeze([
  /\bnot\b/, /\bisn'?t\b/, /\bno longer\b/, /\bmust not\b/, /\bdo not\b/, /\bnever\b/,
  /\bretired\b/, /\bdeprecated\b/, /\bobsolete\b/, /\bunused\b/, /\breplaced\b/, /\bold\b/,
  /不是/, /并非/, /不再/, /不要/, /不可/, /已废弃/, /已停用/, /作废/, /旧版/, /已弃用/,
])

const NEGATION_ANY_GLOBAL = new RegExp(NEGATION_MARKERS.map((marker) => `(?:${marker.source})`).join('|'), 'g')

/** How much a negated evidence line is de-ranked (`hierarchyEvidenceNegation`). */
export const NEGATION_WEIGHT = 0.25

/** How close a negation cue must sit to a matched query term, in characters. */
const NEGATION_AFTER = 24
const NEGATION_BEFORE = 10

/**
 * Whether a line denies the fact it seems to state.
 *
 * The compiler is lexical, so a line like "the legacy profile is not the
 * deployment profile" matches every query term the real fact does. This looks for
 * a negation cue within a short window of a matched term; it is a heuristic for
 * near-duplicate distractor facts, not a parser.
 *
 * @param {string} line
 * @param {string} contextText the question
 * @param {string[] | null} [precomputedTerms]
 * @returns {boolean}
 */
export function hasNegationCue(line, contextText, precomputedTerms = null) {
  const text = String(line ?? '')
  if (!text) return false
  const haystack = text.toLowerCase()
  NEGATION_ANY_GLOBAL.lastIndex = 0
  try {
    let match = NEGATION_ANY_GLOBAL.exec(haystack)
    if (match === null) return false
    const terms = Array.isArray(precomputedTerms)
      ? precomputedTerms
      : [...extractTerms(String(contextText ?? '')).keys()]
    if (terms.length === 0) return false
    const hits = []
    for (const term of terms) {
      let from = 0
      while (hits.length < 60) {
        const at = haystack.indexOf(term, from)
        if (at < 0) break
        hits.push(at)
        from = at + term.length
      }
    }
    if (hits.length === 0) return false
    const hitsNear = (pos) => {
      for (const at of hits) {
        const after = pos - at
        if (after >= 0 ? after <= NEGATION_AFTER : -after <= NEGATION_BEFORE) return true
      }
      return false
    }
    do {
      if (hitsNear(match.index)) return true
      // Preserve overlap with `\bnot\b` when "must not" or "do not" matches cleanly in one pass.
      if (match[0] === 'must not' && hitsNear(match.index + 5)) return true
      if (match[0] === 'do not' && hitsNear(match.index + 3)) return true
      if (match[0] === '') NEGATION_ANY_GLOBAL.lastIndex += 1
    } while ((match = NEGATION_ANY_GLOBAL.exec(haystack)) !== null)
    return false
  } finally {
    NEGATION_ANY_GLOBAL.lastIndex = 0
  }
}

/** IDF weights for the query terms over the evidence pool (`evidenceRank: idf`). */
function evidenceIdfWeights(nodes, contextText, precomputedTerms = null) {
  const terms = Array.isArray(precomputedTerms)
    ? precomputedTerms
    : [...extractTerms(String(contextText ?? '')).keys()]
  if (terms.length === 0) return null
  const lines = []
  for (const node of nodes) for (const line of node.evidenceLines ?? []) lines.push(String(line).toLowerCase())
  if (lines.length === 0) return null
  const weights = new Map()
  for (const term of terms) {
    let df = 0
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].includes(term)) df += 1
    }
    weights.set(term, Math.log(1 + lines.length / Math.max(1, df)))
  }
  return weights
}

function idfScore(weights, line) {
  if (!weights) return 0
  const haystack = String(line ?? '').toLowerCase()
  let score = 0
  for (const [term, weight] of weights) {
    if (haystack.includes(term)) score += weight
  }
  return score
}

function admitEvidence(kept, room, count, matcher, options = {}) {
  const pool = []
  const seen = new Set()
  for (const node of kept) {
    node.admittedEvidence = []
    const lines = node.evidenceLines ?? []
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      const key = evidenceKey(line)
      if (seen.has(key)) continue
      seen.add(key)
      pool.push({
        node,
        line,
        index,
        cost: evidenceCost(line, count, options),
        score: evidenceScore(line, matcher, options),
      })
    }
  }
  pool.sort((left, right) => right.score - left.score || left.index - right.index)
  let left = Number.isFinite(room) ? room : 0
  const chosen = []
  for (const item of pool) {
    if (item.cost > left) continue
    chosen.push(item)
    left -= item.cost
  }
  chosen.sort((left, right) => left.index - right.index)
  for (const item of chosen) item.node.admittedEvidence.push(item.line)
}

/** Drop the admitted bullet that overlaps the question least. Later ties go first. */
function dropWeakestEvidence(kept, matcher, options = {}) {
  let worst = null
  for (const node of kept) {
    for (let index = 0; index < node.admittedEvidence.length; index += 1) {
      const line = node.admittedEvidence[index]
      const score = evidenceScore(line, matcher, options)
      if (
        worst === null
        || score < worst.score
        || (score === worst.score && index > worst.index)
      ) worst = { node, index, score }
    }
  }
  if (!worst) return false
  worst.node.admittedEvidence.splice(worst.index, 1)
  return true
}

/** One evidence block may hold several bullets. Each bullet is admitted on its own. */
function evidencePieces(block) {
  const text = String(block ?? '').trim()
  const bullets = text.split('\n').map((part) => part.trim()).filter((part) => part.startsWith('- '))
  const lines = bullets.length === 0 ? (text ? [text] : []) : bullets.map((bullet) => bullet.replace(/^-+\s*/, ''))
  const pieces = []
  for (const line of lines) pieces.push(...splitMergedMemory(line))
  // An inline `证据：…` line already carries the prefix; a bullet does not.
  // Prefixing both would render `证据：证据：…`, and an empty marker names
  // nothing at all.
  return pieces
    .map((piece) => String(piece).replace(/^证据\s*[:：]\s*/, ''))
    .filter((piece) => piece.trim().length > 0)
    .map((piece) => `证据：${piece}`)
}

/**
 * Split one recall line at the merged-memory boundaries Hindsight writes.
 *
 * A single bullet can hold several memories joined as `(2026-11-29 …)` groups,
 * which makes the whole line one admission unit: at a small ceiling none of it
 * fits and every fact in it is lost. Each group is its own fact, so each is
 * admitted on its own. A line with no such group is returned unchanged.
 *
 * @param {string} line
 * @returns {string[]}
 */
function splitMergedMemory(line) {
  const text = String(line ?? '').trim()
  if (!text) return []
  if (!text.includes('(')) return [text]
  const starts = [...text.matchAll(/\s+\((?=\d{4}-\d{2}-\d{2})/g)].map((match) => match.index)
  if (starts.length === 0) return [text]
  const pieces = []
  const head = text.slice(0, starts[0]).trim()
  if (head) pieces.push(head)
  for (let index = 0; index < starts.length; index += 1) {
    const limit = index + 1 < starts.length ? starts[index + 1] : text.length
    // The boundary match starts at the whitespace before the paren.
    const open = text.indexOf('(', starts[index])
    const group = parenGroup(text, open === -1 ? starts[index] : open, limit)
    if (group) pieces.push(group)
  }
  return pieces.length > 0 ? pieces : [text]
}

/**
 * Read one `(…)` group and return its contents plus anything that follows it.
 *
 * The opening paren is found by a depth scan rather than by stripping the first
 * `(` and the last `)`, so a group that contains its own parentheses comes back
 * balanced and text between two groups is not glued to either.
 *
 * @param {string} text
 * @param {number} start index of the `(`
 * @param {number} limit
 * @returns {string}
 */
function parenGroup(text, start, limit) {
  if (text[start] !== '(') return text.slice(start, limit).trim()
  let depth = 0
  let close = -1
  for (let cursor = start; cursor < limit; cursor += 1) {
    const char = text[cursor]
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) {
        close = cursor
        break
      }
    }
  }
  if (close === -1) return text.slice(start, limit).replace(/^\(/, '').trim()
  const inside = text.slice(start + 1, close).trim()
  const after = text.slice(close + 1, limit).trim()
  if (!after) return inside
  return inside ? `${inside} ${after}` : after
}

/**
 * Bullets under `未挂接证据` are evidence lines, not one indivisible block.
 * A long unmatched fact then cannot hide a later short one.
 *
 * @param {Array<object>} nodes
 * @returns {Array<object>}
 */
function foldUnattached(nodes) {
  const heading = nodes.find((node) => node.heading && String(node.title).trim() === '未挂接证据')
  if (!heading) return nodes
  const byId = indexById(nodes)
  const drop = new Set()
  for (const id of heading.childIds) {
    const child = byId.get(id)
    if (!child || child.heading) continue
    const bullets = String(child.body || '').split('\n').map((part) => part.trim()).filter((part) => part.startsWith('- '))
    if (bullets.length === 0) continue
    heading.evidenceLines = heading.evidenceLines ?? []
    heading.evidenceLines.push(...evidencePieces(bullets.join('\n')))
    drop.add(child.nodeId)
  }
  if (drop.size === 0) return nodes
  const kept = nodes.filter((node) => !drop.has(node.nodeId))
  for (const node of kept) node.childIds = node.childIds.filter((id) => !drop.has(id))
  return kept
}

/** A named page path replaces the heading stack for that page and the blocks under it. */
function rebasePaths(nodes) {
  const byId = indexById(nodes)
  const walk = (node) => {
    const base = node.parentId ? byId.get(node.parentId)?.path : ''
    if (base && !node.pathExplicit) {
      // Only a heading extends the path. A paragraph is content and keeps the
      // path of the heading it sits under.
      node.path = node.heading ? `${base}/${node.title}` : base
    }
    for (const id of node.childIds) {
      const child = byId.get(id)
      if (child) walk(child)
    }
  }
  for (const node of nodes) {
    if (!node.parentId) walk(node)
  }
}

function structuralText(node) {
  const parts = []
  if (node.parentLine) parts.push(node.parentLine)
  if (node.stale) parts.push('过期：是')
  if (node.path) parts.push(`路径：${node.path}`)
  if (node.body) parts.push(node.body)
  return parts.join('\n')
}

/** A stale marker sits in its own block. The heading and the blocks under it are the page. */
function propagateStale(nodes) {
  // Only a heading can be marked, and folding is what marks it: a page that
  // says it is stale names its whole page, so every block under it is stale too.
  const staleHeadings = new Set(nodes.filter((node) => node.heading && node.stale).map((node) => node.nodeId))
  if (staleHeadings.size === 0) return nodes
  for (const node of nodes) {
    if (!node.stale && node.ancestorIds.some((id) => staleHeadings.has(id))) node.stale = true
  }
  return nodes
}

/** Whole leading bullets of a list body, up to the list budget. */
const SLIM_LIST_TOKENS = 200

export function slimList(body, count, terms = []) {
  const text = String(body ?? '')
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  if (lines.length <= 1) return text.trim()
  const measure = typeof count === 'function' ? count : (value) => Math.ceil(String(value).length / 4)
  const hits = (line) => {
    if (!Array.isArray(terms) || terms.length === 0) return 0
    const lower = line.toLowerCase()
    let score = 0
    for (const term of terms) if (lower.includes(term)) score += 1
    return score
  }
  // Keep the bullets the question actually touches first; a long list whose
  // relevant item sits late would otherwise lose it to the budget.
  const order = lines.map((line, index) => ({ line, index, score: hits(line) }))
  const picked = new Set()
  let used = 0
  for (const entry of [...order].sort((a, b) => b.score - a.score || a.index - b.index)) {
    if (entry.score === 0 && picked.size > 0) break
    const cost = measure(entry.line)
    if (used + cost > SLIM_LIST_TOKENS && picked.size > 0) continue
    picked.add(entry.index)
    used += cost
  }
  for (const entry of order) {
    if (picked.has(entry.index)) continue
    if (picked.size >= 2 && used + measure(entry.line) > SLIM_LIST_TOKENS) break
    picked.add(entry.index)
    used += measure(entry.line)
  }
  const kept = order.filter((entry) => picked.has(entry.index)).map((entry) => entry.line)
  const out = [...kept]
  if (kept.length < lines.length) out.push('…')
  return out.join('\n')
}

/** First line of a leaf body, capped so a long paragraph cannot crowd out facts. */
const DENIES_FACT = /(?:not\s+(?:retrievable|present|recorded|available|stated|known)|cannot\s+be\s+stated|unrecorded|unknown|未记录|不可检索|无法确认|没有记录|未找到)/i

/** Whether a prose block denies the very fact the page's evidence states. */
function deniesFact(body) {
  return DENIES_FACT.test(String(body ?? ''))
}

const SLIM_SUMMARY_TOKENS = 40

export function slimBody(body, count, cap = SLIM_SUMMARY_TOKENS, terms = []) {
  const text = String(body ?? '')
  const first = text.split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? ''
  if (!first) return ''
  const words = first.split(/\s+/)
  const measure = typeof count === 'function' ? count : (value) => Math.ceil(String(value).length / 4)
  if (measure(first) <= cap) return first
  // When the paragraph is longer than the cap, cut around the query terms rather
  // than always at the start: the sentence that answers the question is often
  // later (e.g. `refresh_after_consolidation=false` in the middle of a paragraph).
  if (Array.isArray(terms) && terms.length > 0) {
    const lower = first.toLowerCase()
    let hitAt = -1
    for (const term of terms) {
      const at = lower.indexOf(term)
      if (at >= 0 && (hitAt < 0 || at < hitAt)) hitAt = at
    }
    if (hitAt >= 0) {
      const ratio = measure(first) / Math.max(1, first.length)
      const charBudget = Math.max(20, Math.floor(cap / Math.max(0.05, ratio)))
      const before = first.slice(0, hitAt)
      const boundary = Math.max(
        before.lastIndexOf('。'), before.lastIndexOf('！'), before.lastIndexOf('？'),
        before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? '),
        before.lastIndexOf('; '), before.lastIndexOf('；'),
      )
      let start = boundary >= 0 ? boundary + 1 : Math.max(0, hitAt - 24)
      const isAsciiWord = (char) => char !== undefined && /[A-Za-z0-9_]/.test(char)
      if (start > 0) {
        while (start < hitAt && /\s/.test(first[start] ?? '')) start += 1
        // Never begin an excerpt halfway through an English word: prefer the
        // word's own start when close enough, otherwise step forward to the next
        // word without crossing the matched term.
        if (start < hitAt && isAsciiWord(first[start - 1]) && isAsciiWord(first[start])) {
          let back = start
          while (back > 0 && isAsciiWord(first[back - 1])) back -= 1
          if (start - back <= 24) start = back
          else {
            let forward = start
            while (forward < hitAt && isAsciiWord(first[forward])) forward += 1
            if (forward < hitAt) start = forward
          }
        }
      }
      let end = Math.min(first.length, start + charBudget)
      if (end < first.length) {
        const space = first.lastIndexOf(' ', end)
        if (space > start + charBudget * 0.5) end = space
        else if (isAsciiWord(first[end - 1]) && isAsciiWord(first[end])) {
          // Same rule for the trailing edge: extend to the next word boundary
          // when it is close, otherwise fall back to the word's beginning.
          const next = first.indexOf(' ', end)
          if (next !== -1 && next - end <= 16) end = next
          else {
            let back = end
            while (back > start && isAsciiWord(first[back - 1])) back -= 1
            if (back > start + charBudget * 0.5) end = back
          }
        }
        const stop = first.slice(start, end).search(/[。！？.!?]\s*$/)
        if (stop >= 0) end = start + stop + 1
      }
      let excerpt = first.slice(start, end).trim()
      if (start > 0) excerpt = `…${excerpt}`
      if (end < first.length) excerpt = `${excerpt.trimEnd()}…`
      return excerpt
    }
  }
  if (words.length <= 1) {
    // Chinese prose has no spaces: cut by characters at the same token rate so a
    // long paragraph still becomes one readable line instead of the whole block.
    const length = first.length
    const ratio = cap / Math.max(1, measure(first))
    const cut = Math.max(1, Math.floor(length * ratio))
    return cut >= length ? first : `${first.slice(0, cut).trimEnd()}…`
  }
  let out = ''
  for (const word of words) {
    const next = out ? `${out} ${word}` : word
    if (measure(next) > cap) return `${out.trimEnd()}…`
    out = next
  }
  return out || words[0] || ''
}

function renderTree(kept, { slim = false, count = null, summaryTokens = SLIM_SUMMARY_TOKENS, terms = [] } = {}) {
  const byId = indexById(kept)
  const childrenOf = new Map()
  for (let i = 0; i < kept.length; i += 1) childrenOf.set(kept[i].nodeId, [])
  const roots = []
  for (const node of kept) {
    if (node.parentId && byId.has(node.parentId)) childrenOf.get(node.parentId).push(node)
    else roots.push(node)
  }
  const lines = []
  const walk = (node, depth) => {
    const pad = '  '.repeat(depth)
    const related = node.reason === 'related'
    let label
    if (related) label = `关联：${node.title}`
    else if (node.heading || node.childIds.some((id) => byId.has(id)) || depth === 0) {
      label = `${depth === 0 ? '主题' : '子主题'}：${node.title}`
    } else label = ''
    if (label) lines.push(`${pad}${label}`)
    // Slim mode keeps paths only where they orient the reader (ancestor
    // scaffolding) and shortens leaf summaries to one capped line, so the budget
    // it frees goes to evidence instead of navigation prose.
    if (node.path && node.path.includes('/') && (node.heading || depth === 0) && !related
      && (!slim || node.reason === 'ancestor')) {
      lines.push(`${pad}  路径：${node.path}`)
    }
    if (node.stale) {
      const parent = node.parentId ? byId.get(node.parentId) : null
      if (!parent?.stale) lines.push(`${pad}  过期：是`)
    }
    if (node.parentLine && (node.heading || depth === 0)) lines.push(`${pad}  ${node.parentLine}`)
    for (const line of node.admittedEvidence ?? []) lines.push(`${pad}  ${line}`)
    const nested = childrenOf.get(node.nodeId) ?? []
    // A summary that denies the fact its page carries ("values were not
    // retrievable") is worse than no summary: the model trusts it over the fact.
    // Slim mode drops such prose when the section or an ancestor already has
    // admitted evidence; ordinary summaries stay.
    const evidenceInChain = (() => {
      let current = node
      while (current) {
        if ((current.admittedEvidence?.length ?? 0) > 0) return true
        current = current.parentId ? byId.get(current.parentId) : null
      }
      return false
    })()
    const evidenceSpeaks = slim && evidenceInChain && deniesFact(node.body)
    if (!node.bare && node.body && !node.heading) {
      if (evidenceSpeaks) {
        // skip the prose; the facts below carry the section
      } else {
      const bodyPad = label ? `${pad}  ` : pad
      // A bullet block is already a fact list: capping it to one line would drop
      // every bullet after the first, so slim trims prose and keeps a bounded
      // number of whole bullets (long lists still lose their tail, not their head).
      const isList = /^[-*]\s/.test(String(node.body).trimStart())
      const body = slim ? (isList ? slimList(node.body, count, terms) : slimBody(node.body, count, summaryTokens, terms)) : node.body
      const asSummary = depth > 0 && nested.length === 0 && node.reason !== 'related' && node.reason !== 'unattached'
      // `摘要：- [fact] …` reads as a label on a bullet. Only prose gets the prefix.
      pushBody(lines, bodyPad, asSummary && label === '' && !isList ? `摘要：${body}` : body)
      }
    } else if (node.heading && node.body && !node.bare && !evidenceSpeaks) {
      // The block may open with the heading line itself, which the label above
      // already prints. `主题：X` followed by `## X` reads as two sections.
      pushBody(lines, `${pad}  `, bodyWithoutTitle(node.body, node.title))
    }
    for (const child of nested) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  return lines.join('\n').trim()
}

/**
 * Collect evidence whose page did not survive, as one unmatched section.
 *
 * Returns null when there is nothing to rescue, when the payload already has
 * an unmatched section, or when not one line fits. The caller keeps it only if
 * at least one line survives the budget.
 *
 * @param {object} input
 * @param {Array<object>} input.nodes
 * @param {Array<object>} input.kept
 * @param {number} input.budget
 * @param {string} input.rendered
 * @param {(text: string) => number} input.count
 * @param {(text: string) => number} input.matcher
 * @returns {object | null}
 */
function orphanEvidenceLines({ nodes, kept, budget, rendered, count, matcher, options = {} }) {
  // Facts that belonged to a page that did not fit still matter, and so do facts
  // already parked under an unattached section: rescue into it instead of giving
  // up, which used to lose the page's evidence entirely.
  const existing = kept.find((node) => String(node.title ?? '').trim() === '未挂接证据') ?? null
  const admitted = new Set()
  const seenKeys = new Set()
  for (const node of kept) for (const line of node.admittedEvidence ?? []) {
    admitted.add(line)
    seenKeys.add(evidenceKey(line))
  }
  const seenPool = new Set(admitted)
  const keptIds = new Set(kept.map((node) => node.nodeId))
  const pool = []
  for (const node of nodes) {
    // A kept section can still have evidence that never fit its page slot: that
    // line is as orphaned as one whose page was dropped, so both belong here.
    const nodeAdmitted = new Set(node.admittedEvidence ?? [])
    const lines = keptIds.has(node.nodeId)
      ? (node.evidenceLines ?? []).filter((line) => !nodeAdmitted.has(line))
      : (node.evidenceLines ?? [])
    for (const line of lines) {
      if (seenPool.has(line)) continue
      const key = evidenceKey(line)
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      seenPool.add(line)
      pool.push({ line, cost: evidenceCost(line, count, options), score: evidenceScore(line, matcher, options) })
    }
  }
  if (pool.length === 0) return { lines: [], existing, evicted: [] }
  pool.sort((left, right) => right.score - left.score)
  let room = budget - count(rendered)
  const sectionOverhead = existing ? 0 : count('\n主题：未挂接证据')
  const lines = []
  const evicted = []
  // A kept section's cheap, low-value evidence can fill the room before the
  // rescued fact is considered. If the rescue line outranks an already admitted
  // one, evict that line to make room; without this a page's own distractor
  // bullets can crowd out the fact they were attached to.
  const weakestAdmitted = () => {
    let worst = null
    for (const node of kept) {
      const admittedLines = node.admittedEvidence ?? []
      for (let index = 0; index < admittedLines.length; index += 1) {
        const line = admittedLines[index]
        const score = evidenceScore(line, matcher, options)
        if (worst === null || score < worst.score) {
          worst = { node, index, line, score, cost: evidenceCost(line, count, options) }
        }
      }
    }
    return worst
  }
  for (const item of pool) {
    const needed = item.cost + (lines.length === 0 ? sectionOverhead : 0)
    if (needed > room) {
      const maxEvictions = kept.reduce((sum, node) => sum + (node.admittedEvidence?.length ?? 0), 0)
      const startRoom = room
      const staged = []
      let guard = 0
      while (needed > room && guard < maxEvictions) {
        const weakest = weakestAdmitted()
        if (!weakest || weakest.score >= item.score) break
        weakest.node.admittedEvidence.splice(weakest.index, 1)
        staged.push({ node: weakest.node, index: weakest.index, line: weakest.line })
        room += weakest.cost
        guard += 1
      }
      if (needed > room) {
        for (let i = staged.length - 1; i >= 0; i -= 1) {
          staged[i].node.admittedEvidence.splice(staged[i].index, 0, staged[i].line)
        }
        room = startRoom
        continue
      }
      for (const entry of staged) evicted.push({ node: entry.node, line: entry.line ?? null })
    }
    lines.push(item.line)
    room -= needed
  }
  return { lines, existing, evicted }
}

function orphanEvidenceNode(lines = []) {
  return {
    nodeId: 'orphan-evidence',
    index: Number.MAX_SAFE_INTEGER,
    level: 1,
    title: '未挂接证据',
    text: '',
    body: '',
    bare: false,
    heading: true,
    parentId: null,
    ancestorIds: [],
    childIds: [],
    relatedIds: [],
    path: '',
    summary: '',
    sourceIds: [],
    version: null,
    acl: null,
    scores: null,
    freshness: 0,
    stale: false,
    reason: 'unattached',
    admittedEvidence: [...lines],
    tokens: 0,
  }
}

/**
 * Drop the leading heading line from a block that is already labelled above it.
 *
 * @param {string} body
 * @param {string} title
 * @returns {string}
 */
function bodyWithoutTitle(body, title) {
  const text = String(body ?? '')
  const lines = text.split('\n')
  const first = lines[0]?.trim() ?? ''
  if (!first.startsWith('#')) return text
  if (!sameTitle(first.replace(/^#+\s*/, ''), title)) return text
  return lines.slice(1).join('\n').replace(/^[ \t]*\r?\n/, '')
}

/**
 * Append a body that may hold several lines, keeping every line under its node.
 *
 * A raw multi-line body used to leave its second line at column zero, which
 * reads as a new root in the tree. Continuation lines keep the same pad.
 *
 * @param {string[]} lines
 * @param {string} pad
 * @param {string} body
 */
function pushBody(lines, pad, body) {
  const parts = String(body ?? '').split('\n')
  for (const part of parts) lines.push(part.trim() === '' ? '' : `${pad}${part}`)
}

function footerText({ kept, total, totalTokens, keptTokens, grain, componentWeights, compact = false, hintsOf = evidenceHints }) {
  const nodesTotal = Number(total) || kept.length
  // The source pointers are this compiler's own annotation. When the payload is
  // too tight to carry a fact, giving them up buys the fact instead.
  const sources = compact ? [] : [...new Set(kept.flatMap((node) => {
    const hints = hintsOf(node.text)
    return [...node.sourceIds, ...hints]
  }))].slice(0, 6)
  const sourceNote = sources.length > 0 ? `\nSources: ${sources.join('; ')}` : ''
  const verifyNote = !compact && kept.some((node) => node.needsVerify)
    ? '\nVerify: an unanchored failure lesson is included — check current code/tests before acting.'
    : ''
  // Compact footers keep the counts and drop the rest: weights, sources and the
  // verify note are this compiler's own annotation, and a fact is worth more.
  const weightText = compact ? '' : `weights ${COMPONENT_KEYS.map((key) => `${key} ${componentWeights[key]}`).join(', ')}; `
  // Measure the text that was actually rendered. A node's own tokens miss the
  // evidence lines admitted afterwards, which made the footer understate the
  // payload it was describing.
  const shown = Number.isFinite(Number(keptTokens)) ? Number(keptTokens) : kept.reduce((sum, node) => sum + node.tokens, 0)
  // Evidence lines belong to the kept text but not to any node's tokens, so
  // the total must not read smaller than the part that was kept.
  const totalShown = Math.max(Number(totalTokens) || 0, shown)
  return `\n\n…[dsh-hindsight-tuner: hierarchy view kept ${kept.length} of ${nodesTotal} nodes (~${shown} of ~${totalShown} tokens; grain ${grain}; ${weightText}${HIERARCHY_VIEW_VERSION}).${sourceNote}${verifyNote} Ask Hindsight for the full recall explicitly if you need the rest.]`}

/**
 * Compile a recall, or an explicit node list, into a hierarchy-aware view.
 *
 * Returns null when there is nothing to choose between, when no node scores
 * above zero, or when nothing fits the budget. The governor then falls back
 * to ordinary truncation, so this policy cannot inject an empty shell.
 *
 * @param {object} options
 * @param {string} [options.text] markdown recall; ignored when `nodes` is set
 * @param {Array<object>} [options.nodes] explicit nodes (parentId, scores, version, acl)
 * @param {string} [options.contextText] this turn's non-memory text, used for overlap
 * @param {'fact'|'summary'|'relation'} [options.grain] weights follow this when set; otherwise the grain is classified from `contextText`
 * @param {number} options.budget token ceiling for the rendered result, footer included
 * @param {(text: string) => number} [options.count]
 * @param {object} [options.componentWeights]
 * @param {object} [options.jointWeights]
 * @param {number} [options.parentDecay]
 * @param {number} [options.maxAncestorDepth]
 * @returns {object | null}
 */
export function hierarchyView({
  text = '',
  nodes: explicit,
  contextText = '',
  grain: suppliedGrain,
  budget,
  count = estimateTokens,
  componentWeights,
  jointWeights,
  parentDecay = DEFAULT_PARENT_DECAY,
  maxAncestorDepth = DEFAULT_MAX_ANCESTOR_DEPTH,
  evidenceFloorPct = 0,
  evidenceRank = EVIDENCE_RANK_OVERLAP,
  evidenceNegation = false,
  structureDetail = 'full',
  slimSummaryTokens = SLIM_SUMMARY_TOKENS,
} = {}) {
  if (!Number.isFinite(budget) || budget <= 0) return null
  const useExplicit = Array.isArray(explicit) && explicit.length > 0
  const nodes = useExplicit ? normalizeHierarchyNodes(explicit) : nodesFromMarkdown(text)
  // Query terms steer slim summaries and lists toward the sentences the question
  // touches; full rendering ignores them.
  const slimTerms = structureDetail === 'slim' ? [...extractTerms(contextText).keys()] : []
  // The hierarchy recall channel appends the bank's semantic score to its
  // bullets as `‹s=0.93›`. Take it off the text, keep it for the ranking step.
  const semanticScores = new Map()
  for (const node of nodes) {
    if (!node.evidenceLines || node.evidenceLines.length === 0) continue
    node.evidenceLines = node.evidenceLines.map((line) => {
      const match = /\s*‹s=([0-9.]+)›\s*$/.exec(line)
      if (!match) return line
      const stripped = line.slice(0, match.index).trimEnd()
      semanticScores.set(stripped, Number(match[1]))
      return stripped
    })
  }
  const totalEvidence = nodes.reduce((sum, node) => sum + (node.evidenceLines?.length ?? 0), 0)
  if (nodes.length < 2 && totalEvidence < 2) return null
  const grain = QUERY_GRAINS.includes(suppliedGrain) ? suppliedGrain : classifyQueryGrain(contextText)
  const components = componentWeightsFor(grain, componentWeights)
  const joint = jointWeightsFor(jointWeights)
  const contextMatcher = createMatcher(contextText)
  const textHintsCache = new Map()
  if (!useExplicit) {
    for (const node of nodes) textHintsCache.set(node.text, node.sourceIds)
  }
  scoreHierarchyNodes({
    nodes,
    contextText,
    grain,
    componentWeights: components,
    jointWeights: joint,
    parentDecay,
    maxAncestorDepth,
    matcher: contextMatcher,
    hintsCache: textHintsCache,
  })
  if (!nodes.some((node) => node.semantic > 0 || node.support > 0)) return null
  for (const node of nodes) {
    node.admittedEvidence = []
    node.tokens = Math.max(0, count(structuralText(node) || node.title))
  }
  const byId = indexById(nodes)
  const selected = []
  const selectedSet = new Set()
  let usedTokens = 0

  const ancestorsToMount = (node) => ancestorChain(node, byId)
    .filter((parent) => sameConstraint(node, parent) && !selectedSet.has(parent.nodeId))

  // Bound the work on a pathological payload. A smaller payload is scanned in
  // full, so ordinary turns are untouched.
  const candidates = nodes.length > MAX_CANDIDATE_NODES
    ? nodes
      .map((node) => ({ node, bound: jointOf(node, 0, joint) }))
      .sort((left, right) => right.bound - left.bound || left.node.index - right.node.index)
      .slice(0, MAX_CANDIDATE_NODES)
      .map((entry) => entry.node)
    : nodes

  // `hierarchyEvidenceFloorPct`: keep a share of the ceiling for evidence and let
  // the tree compete for the rest. Off by default; when no node carries evidence
  // the reserve is zero and the selection is unchanged.
  const reserve = evidenceReserveFor(budget, evidenceFloorPct, nodes.some((node) => (node.evidenceLines?.length ?? 0) > 0))
  const structuralBudget = budget - reserve

  const tracker = createRedundancyTracker(candidates, (node) => node.body || node.text)
  const cachedScore = Float64Array.from(candidates, (node) => jointOf(node, 0, joint))
  const eligible = new Uint8Array(candidates.length)
  const inactive = new Uint8Array(candidates.length)
  const candidateIndexById = new Map()
  for (let i = 0; i < candidates.length; i += 1) {
    const node = candidates[i]
    candidateIndexById.set(node.nodeId, i)
    // A bare heading is scaffolding, unless it owns evidence lines: then the
    // page and its facts are worth a slot on their own.
    const ownsEvidence = (node.evidenceLines?.length ?? 0) > 0
    // Level, path depth and a nearby parent are tie-breaks among nodes the
    // turn actually touches. They must not spend budget on a section whose
    // own text, summary, path and links are all silent. Child-support is the
    // exception: several matching children are why the parent is kept.
    if ((!node.bare || ownsEvidence) && (node.semantic > 0 || node.support > 0)) {
      eligible[i] = 1
    } else {
      inactive[i] = 1
    }
  }
  const addSelectedNode = (node) => {
    if (selectedSet.has(node.nodeId)) return false
    selectedSet.add(node.nodeId)
    usedTokens += node.tokens
    const candidateIdx = candidateIndexById.get(node.nodeId)
    if (candidateIdx !== undefined) inactive[candidateIdx] = 1
    return true
  }

  const fillSelection = (limit) => {
    for (;;) {
      let bestIdx = -1
      let bestScore = -Infinity
      for (let i = 0; i < candidates.length; i += 1) {
        if (inactive[i]) continue
        const score = cachedScore[i]
        if (score <= 0) continue
        if (
          bestIdx === -1
          || score > bestScore
          || (score === bestScore && candidates[i].index < candidates[bestIdx].index)
        ) {
          bestIdx = i
          bestScore = score
        }
      }
      if (bestIdx === -1) break
      const bestNode = candidates[bestIdx]
      const needed = ancestorsToMount(bestNode)
      const cost = bestNode.tokens + needed.reduce((sum, parent) => sum + parent.tokens, 0)
      if (usedTokens + cost > limit) {
        inactive[bestIdx] = 1
        continue
      }
      const bestRedundancy = tracker.redundancy[bestIdx]
      for (const parent of needed) {
        parent.reason = parent.reason ?? 'ancestor'
        addSelectedNode(parent)
      }
      bestNode.reason = 'seed'
      bestNode.redundancy = bestRedundancy
      bestNode.joint = bestScore
      addSelectedNode(bestNode)
      selected.push(bestNode)
      tracker.select(bestIdx, (idx, nextRedundancy) => {
        cachedScore[idx] = jointOf(candidates[idx], nextRedundancy, joint)
      })
    }
  }
  fillSelection(structuralBudget)
  if (selected.length === 0 && reserve > 0) {
    // A reserve must never make the payload empty: if the tree cannot fit what
    // is left, fall back to the whole ceiling and let admission have the rest.
    for (let i = 0; i < candidates.length; i += 1) inactive[i] = eligible[i] ? 0 : 1
    fillSelection(budget)
  }
  // No early return on an empty selection: if nothing structural fits, the
  // evidence rescue below can still deliver the facts.
  const seeds = [...selected]
  let expanded = 0
  const tryExpand = (node, reason, seed) => {
    if (!node || expanded >= MAX_EXPANSION_NODES || selectedSet.has(node.nodeId)) return
    if (!sameConstraint(seed, node)) return
    // Related edges and parent promotion are structural: the edge is the reason
    // to include the node, even when its own text does not match the query.
    // Siblings and children still need their own semantic signal, otherwise a
    // wide topic would drag in every neighbour.
    if (node.semantic <= 0 && reason !== 'merge' && reason !== 'related') return
    const needed = ancestorsToMount(node).filter((parent) => sameConstraint(seed, parent))
    const cost = (selectedSet.has(node.nodeId) ? 0 : node.tokens) + needed.reduce((sum, parent) => sum + parent.tokens, 0)
    if (usedTokens + cost > structuralBudget) return
    for (const parent of needed) {
      parent.reason = parent.reason ?? 'ancestor'
      addSelectedNode(parent)
    }
    if (!selectedSet.has(node.nodeId)) {
      node.reason = reason
      addSelectedNode(node)
      selected.push(node)
      expanded += 1
    }
  }

  for (const node of nodes) {
    if (node.support <= 0) continue
    const hotChildren = node.childIds.filter((id) => selectedSet.has(id))
    if (hotChildren.length >= CHILD_SUPPORT_MIN_COUNT) {
      const seed = byId.get(hotChildren[0])
      tryExpand(node, 'merge', seed)
    }
  }
  if (grain === 'fact') {
    for (const seed of seeds) {
      const children = seed.childIds
        .map((id) => byId.get(id))
        .filter(Boolean)
        .sort((left, right) => right.semantic - left.semantic || left.index - right.index)
      let added = 0
      for (const child of children) {
        if (added >= 2) break
        const before = selectedSet.size
        tryExpand(child, 'child', seed)
        if (selectedSet.size > before) added += 1
      }
    }
  }
  if (grain === 'summary' || grain === 'relation') {
    for (const seed of seeds) {
      if (!seed.parentId) continue
      const parent = byId.get(seed.parentId)
      if (!parent) continue
      const siblings = parent.childIds
        .map((id) => byId.get(id))
        .filter((node) => node && node.nodeId !== seed.nodeId)
        .sort((left, right) => right.semantic - left.semantic || left.index - right.index)
      let added = 0
      for (const sibling of siblings) {
        if (added >= 2) break
        const before = selectedSet.size
        tryExpand(sibling, 'sibling', seed)
        if (selectedSet.size > before) added += 1
      }
    }
  }
  for (const seed of seeds) {
    let added = 0
    for (const id of seed.relatedIds) {
      if (added >= 2) break
      const target = byId.get(id)
      const before = selectedSet.size
      tryExpand(target, 'related', seed)
      if (target?.heading) {
        for (const childId of target.childIds) {
          const child = byId.get(childId)
          if (!child || child.heading) continue
          tryExpand(child, 'related', seed)
        }
      }
      if (selectedSet.size > before) added += 1
    }
  }

  // Bullets that matched no page are still facts. Keep them after the seeds
  // when the budget has room, so trimming cannot hide a fact behind a wrong page.
  const unattachedHeading = nodes.find((node) => node.heading && String(node.title).trim() === '未挂接证据')
  if (unattachedHeading && !selectedSet.has(unattachedHeading.nodeId)) {
    const children = unattachedHeading.childIds
      .map((id) => byId.get(id))
      .filter((node) => node && !node.bare && String(node.body || node.text || '').trim())
    const queue = unattachedHeading.bare ? [unattachedHeading, ...children] : [unattachedHeading, ...children]
    const fitting = []
    let used = usedTokens
    for (const node of queue) {
      if (selectedSet.has(node.nodeId)) continue
      if (used + node.tokens > structuralBudget) break
      fitting.push(node)
      used += node.tokens
    }
    const useful = fitting.some((node) => !node.bare && String(node.body || node.text || '').trim())
      || ((unattachedHeading.evidenceLines?.length ?? 0) > 0 && fitting.includes(unattachedHeading))
    if (useful) {
      for (const node of fitting) {
        node.reason = node.reason ?? 'unattached'
        addSelectedNode(node)
        selected.push(node)
      }
    }
  }

  const totalTokens = nodes.reduce((sum, node) => sum + node.tokens, 0)
  // Ancestors are scaffolding. Keep one only while a selected descendant still
  // cites it; dropping the last child must drop the heading too, or the model
  // receives a title with no evidence under it.
  const keptNodes = () => {
    const alive = [...selectedSet].filter((id) => byId.get(id)?.reason !== 'ancestor')
    const wanted = new Set(alive)
    for (const id of alive) {
      for (const ancestorId of byId.get(id).ancestorIds) {
        if (selectedSet.has(ancestorId)) wanted.add(ancestorId)
      }
    }
    return nodes.filter((node) => wanted.has(node.nodeId))
  }

  let kept = keptNodes()
  // The unmatched-evidence section is not a node of the payload, so it is not
  // in `nodes`. Count it when it is kept, or the footer would claim more
  // sections kept than it lists.
  let extraNodes = 0
  let compactFooter = false
  let cachedBodyStr = null
  let cachedBodyTok = 0
  let cachedFullStr = null
  let cachedFullTok = 0
  const countCached = (str) => {
    if (str.length < 256) return count(str)
    if (str === cachedFullStr) return cachedFullTok
    if (str === cachedBodyStr) return cachedBodyTok
    const tok = count(str)
    cachedBodyStr = cachedFullStr
    cachedBodyTok = cachedFullTok
    cachedFullStr = str
    cachedFullTok = tok
    return tok
  }
  const cachedHints = (value) => {
    const key = String(value ?? '')
    let cached = textHintsCache.get(key)
    if (!cached) {
      cached = evidenceHints(key)
      textHintsCache.set(key, cached)
    }
    return cached
  }
  const paint = (rows) => {
    const body = renderTree(rows, { slim: structureDetail === 'slim', count, summaryTokens: slimSummaryTokens, terms: slimTerms })
    const footer = footerText({
      kept: rows,
      total: nodes.length + extraNodes,
      totalTokens,
      keptTokens: countCached(body),
      grain,
      componentWeights: components,
      compact: compactFooter,
      hintsOf: cachedHints,
    })
    return `${body}${footer}`
  }
  const buildResult = (rows, body, rescuedList = []) => {
    const sources = [...new Set(rows.flatMap((node) => [...node.sourceIds, ...cachedHints(node.text)]))].slice(0, 6)
    const reasons = {}
    for (const node of rows) {
      const reason = node.reason ?? 'seed'
      reasons[reason] = (reasons[reason] ?? 0) + 1
    }
    const rescuedCounts = new Map()
    for (const line of rescuedList) rescuedCounts.set(line, (rescuedCounts.get(line) ?? 0) + 1)
    let dropped = 0
    for (const node of rows) {
      if (node.nodeId === 'orphan-evidence') continue
      const admittedCounts = new Map()
      for (const line of node.admittedEvidence ?? []) admittedCounts.set(line, (admittedCounts.get(line) ?? 0) + 1)
      for (const line of node.evidenceLines ?? []) {
        const admittedLeft = admittedCounts.get(line) ?? 0
        if (admittedLeft > 0) {
          admittedCounts.set(line, admittedLeft - 1)
          continue
        }
        const rescuedLeft = rescuedCounts.get(line) ?? 0
        if (rescuedLeft > 0) {
          rescuedCounts.set(line, rescuedLeft - 1)
          continue
        }
        dropped += 1
      }
    }
    // `dropped` has always counted only admitted-page misses so the existing
    // journal/status field stays compatible. Candidate lines on a page that
    // never made the kept set used to be invisible; publish the pool size too
    // so delivery is `kept + rescued` out of `candidates` rather than an
    // apparently complete denominator.
    const candidateKeys = new Set()
    for (const node of nodes) {
      for (const line of node.evidenceLines ?? []) candidateKeys.add(evidenceKey(line))
    }
    return {
      text: body,
      blocks: nodes.length,
      kept: rows.length,
      omitted: Math.max(0, nodes.length + extraNodes - rows.length),
      tokens: countCached(body),
      sources,
      verificationNeeded: rows.some((node) => node.needsVerify),
      grain,
      componentWeights: { ...components },
      policyVersion: HIERARCHY_VIEW_VERSION,
      reasons,
      evidence: {
        kept: rows.reduce((sum, node) => sum + (node.admittedEvidence?.length ?? 0), 0),
        rescued: rescuedList.length,
        dropped,
        candidates: candidateKeys.size,
      },
      // How many kept sections carry the bank's own search prior. Without this a
      // reader cannot tell a tree held up by the server's embedding index from one
      // held up by lexical overlap alone.
      hits: rows.filter((node) => node.hit === true).length,
      // Descendants inherit the page's prior; only the owning page is a direct
      // server hit. Keeping both counters stops "hits" from reading as an
      // embedding-ranked page count.
      directHits: rows.filter((node) => node.hit === true && node.hitInherited !== true).length,
      selected: rows.map((node) => ({
        nodeId: node.nodeId,
        reason: node.reason ?? 'seed',
        path: node.path,
        joint: node.joint,
      })),
    }
  }
  const evidenceMatcher = contextMatcher
  const contextTerms = [...extractTerms(String(contextText ?? '')).keys()]
  // `evidenceRank: idf` weights query terms by how rare they are in this pool, so
  // a line carrying one distinctive identifier can outrank a line that repeats a
  // common word many times. `evidenceNegation` de-ranks near-duplicate denials.
  const evidenceOptions = {
    rank: EVIDENCE_RANKS.includes(evidenceRank) ? evidenceRank : EVIDENCE_RANK_OVERLAP,
    idf: evidenceRank === EVIDENCE_RANK_IDF ? evidenceIdfWeights(nodes, contextText, contextTerms) : null,
    negation: evidenceNegation === true,
    contextText,
    contextTerms,
    semanticScores,
    scoreCache: new Map(),
    costCache: new Map(),
  }
  let rendered = ''
  const droppableVictim = (rows) => {
    let victim = null
    for (const node of rows) {
      if (node.reason === 'ancestor') continue
      if (victim === null) {
        victim = node
        continue
      }
      const nodeExpansion = node.reason === 'seed' ? 1 : 0
      const victimExpansion = victim.reason === 'seed' ? 1 : 0
      if (nodeExpansion !== victimExpansion) {
        if (nodeExpansion < victimExpansion) victim = node
        continue
      }
      const nodeScore = node.joint ?? node.semantic
      const victimScore = victim.joint ?? victim.semantic
      if (nodeScore < victimScore || (nodeScore === victimScore && node.index > victim.index)) {
        victim = node
      }
    }
    return victim
  }
  const trimTo = (limit) => {
    let rows = keptNodes()
    if (rows.length === 0) return null
    let body = paint(rows)
    while (countCached(body) > limit) {
      const victim = droppableVictim(rows)
      if (!victim) return null
      selectedSet.delete(victim.nodeId)
      rows = keptNodes()
      if (rows.length === 0) return null
      body = paint(rows)
    }
    return { kept: rows, rendered: body }
  }
  const preTrim = new Set(selectedSet)
  let trimmed = trimTo(structuralBudget)
  if (!trimmed && reserve > 0) {
    selectedSet.clear()
    for (const id of preTrim) selectedSet.add(id)
    trimmed = trimTo(budget)
  }
  const rescueOnlyView = () => {
    // No section fits the ceiling. The facts may still: rescue what evidence the
    // payload carries into an unmatched section instead of injecting nothing.
    const rescueOnly = orphanEvidenceLines({
      nodes,
      kept: [],
      budget,
      rendered: '',
      count: countCached,
      matcher: evidenceMatcher,
      options: evidenceOptions,
    })
    if (rescueOnly.lines.length === 0) return null
    const orphan = orphanEvidenceNode(rescueOnly.lines)
    kept = [orphan]
    extraNodes = 1
    rendered = paint(kept)
    while (countCached(rendered) > budget && orphan.admittedEvidence.length > 0) {
      orphan.admittedEvidence.pop()
      rendered = paint(kept)
    }
    if (orphan.admittedEvidence.length === 0) {
      compactFooter = true
      orphan.admittedEvidence.push(...rescueOnly.lines)
      rendered = paint(kept)
      while (countCached(rendered) > budget && orphan.admittedEvidence.length > 0) {
        orphan.admittedEvidence.pop()
        rendered = paint(kept)
      }
      if (orphan.admittedEvidence.length === 0) {
        compactFooter = false
        return null
      }
    }
    return buildResult(kept, rendered, orphan.admittedEvidence)
  }
  if (!trimmed) return rescueOnlyView()
  kept = trimmed.kept
  rendered = trimmed.rendered
  // Evidence hangs on a page that already fit. Overlapping bullets are
  // admitted first; any that still fit follow. Render order stays the page
  // order. A line that does not fit is dropped before any matching fact.
  admitEvidence(kept, budget - countCached(rendered), countCached, evidenceMatcher, evidenceOptions)
  rendered = paint(kept)
  while (countCached(rendered) > budget && dropWeakestEvidence(kept, evidenceMatcher, evidenceOptions)) {
    rendered = paint(kept)
  }
  // The source pointers cost a line and buy nothing the model needs to answer.
  // When the payload could not carry a single fact, spend that line on one.
  if (kept.every((node) => (node.admittedEvidence?.length ?? 0) === 0)
    && kept.some((node) => (node.evidenceLines?.length ?? 0) > 0)) {
    const withSources = rendered
    compactFooter = true
    rendered = paint(kept)
    admitEvidence(kept, budget - countCached(rendered), countCached, evidenceMatcher, evidenceOptions)
    rendered = paint(kept)
    while (countCached(rendered) > budget && dropWeakestEvidence(kept, evidenceMatcher, evidenceOptions)) {
      rendered = paint(kept)
    }
    if (kept.every((node) => (node.admittedEvidence?.length ?? 0) === 0)) {
      compactFooter = false
      rendered = withSources
    }
  }
  let droppedEmpty = false
  for (const node of kept) {
    if (node.reason === 'unattached' && node.bare && (node.admittedEvidence?.length ?? 0) === 0) {
      selectedSet.delete(node.nodeId)
      droppedEmpty = true
      continue
    }
    // A page heading bought only for its evidence is worthless once not one
    // line of that evidence fits: it would be a title with nothing under it.
    if (
      node.reason === 'seed'
      && node.bare
      && node.heading
      && (node.admittedEvidence?.length ?? 0) === 0
      && !kept.some((child) => child.parentId === node.nodeId)
    ) {
      selectedSet.delete(node.nodeId)
      droppedEmpty = true
    }
  }
  if (droppedEmpty) {
    kept = keptNodes()
    if (kept.length === 0) return rescueOnlyView()
    rendered = paint(kept)
  }
  // Evidence hangs on its page. When that page did not fit, its facts would
  // vanish with it, so they move to the unmatched section instead. A wrong or
  // oversized page must not hide a fact.
  const admittedSnapshot = kept.map((node) => ({ node, lines: [...(node.admittedEvidence ?? [])] }))
  const restoreAdmittedSnapshot = () => {
    for (const entry of admittedSnapshot) entry.node.admittedEvidence = [...entry.lines]
  }
  const rescue = orphanEvidenceLines({
    nodes,
    kept,
    budget,
    rendered,
    count: countCached,
    matcher: evidenceMatcher,
    options: evidenceOptions,
  })
  let rescuedLines = []
  if (rescue.lines.length > 0) {
    if (rescue.existing) {
      const start = rescue.existing.admittedEvidence.length
      rescue.existing.admittedEvidence.push(...rescue.lines)
      rendered = paint(kept)
      while (countCached(rendered) > budget && rescue.existing.admittedEvidence.length > start) {
        rescue.existing.admittedEvidence.pop()
        rendered = paint(kept)
      }
      if (rescue.existing.admittedEvidence.length === start) {
        restoreAdmittedSnapshot()
        rendered = paint(kept)
      } else {
        rescuedLines = rescue.existing.admittedEvidence.slice(start)
      }
    } else {
      const orphan = orphanEvidenceNode(rescue.lines)
      kept = [...kept, orphan]
      extraNodes = 1
      rendered = paint(kept)
      while (countCached(rendered) > budget && orphan.admittedEvidence.length > 0) {
        orphan.admittedEvidence.pop()
        rendered = paint(kept)
      }
      if (orphan.admittedEvidence.length === 0) {
        kept = kept.filter((node) => node !== orphan)
        extraNodes = 0
        restoreAdmittedSnapshot()
        rendered = paint(kept)
      } else {
        rescuedLines = [...orphan.admittedEvidence]
      }
    }
    if (rescuedLines.length > 0 && rescue.evicted.length > 0 && rescuedLines.length < rescue.lines.length) {
      const sortedEvicted = [...rescue.evicted].sort(
        (left, right) => evidenceScore(right.line, evidenceMatcher, evidenceOptions)
          - evidenceScore(left.line, evidenceMatcher, evidenceOptions),
      )
      for (const entry of sortedEvicted) {
        if (!entry.line || !kept.includes(entry.node) || entry.node.admittedEvidence.includes(entry.line)) continue
        entry.node.admittedEvidence.push(entry.line)
        const candidateRendered = paint(kept)
        if (countCached(candidateRendered) <= budget) {
          rendered = candidateRendered
        } else {
          entry.node.admittedEvidence.pop()
        }
      }
    }
  }
  if (kept.length === 0) return null
  return buildResult(kept, rendered, rescuedLines)
}

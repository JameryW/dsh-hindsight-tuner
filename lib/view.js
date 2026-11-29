/**
 * Budgeted View: choose which facts from a recall to inject instead of keeping
 * the prefix.
 *
 * Truncation is cheap but arbitrary: when a recall is larger than the turn's
 * budget, cutting the tail can throw away the one paragraph that matches the
 * task. This module splits the recall into fact-sized blocks, scores each block
 * against the current turn's own text (file paths, identifiers, error strings),
 * and spends the budget on the blocks most likely to matter. It stays
 * dependency-free and explainable: the score is lexical overlap plus explicit
 * evidence pointers, and the injected text carries a footer saying how much was
 * kept and a source note naming the commit/page/path evidence found in a block.
 *
 * Nothing here talks to Hindsight or reads the filesystem; the caller passes the
 * turn's non-memory text and a token counter, so the policy is testable alone.
 */
import { CAMEL_BOUNDARY, estimateTokens, splitBlocks, termMatches } from './tokens.js'

export const VIEW_POLICIES = ['truncate', 'budgeted']

/** How many recent non-memory messages describe the current task. */
export const DEFAULT_VIEW_CONTEXT_MESSAGES = 8

/**
 * WikiTrace: a memory that names the commit/page/path it came from is more
 * trustworthy than one that only asserts a conclusion. Weight evidence-bearing
 * blocks by a fixed bonus so they survive a tight budget before unsourced ones.
 */
export const EVIDENCE_BONUS = 0.15

/** Wording used by failure lessons that may be stale unless they carry an anchor. */
const FAILURE_LESSON = /\b(?:fail(?:ed|ure|s)?|error|bug|regress(?:ed|ion)?|root cause|broke|broken|crash(?:ed)?|mistake|pitfall|avoid|do not|don't|never)\b/i

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'not', 'are', 'was',
  'were', 'have', 'has', 'had', 'but', 'you', 'your', 'our', 'its', 'can',
  'could', 'should', 'would', 'use', 'using', 'used', 'into', 'than', 'then',
  'when', 'what', 'which', 'while', 'also', 'just', 'only', 'more', 'most',
  'some', 'any', 'all', 'one', 'two', 'new', 'old', 'get', 'got', 'make',
  'made', 'see', 'look', 'like', 'need', 'want', 'must', 'may', 'might',
  'will', 'does', 'did', 'done', 'add', 'adds', 'added', 'fix', 'fixes',
  'fixed', 'test', 'tests', 'code', 'file', 'files', 'run', 'runs', 'ran',
  'memory', 'recall', 'page', 'pages', 'note', 'notes',
])

const CODE_TOKEN = /[A-Za-z_$][\w$.@/-]{2,}/g
const CJK_RUN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]{2,}/g
const PATH_HINT = /`([^`\n]{2,120}?\.(?:[cm]?[jt]sx?|md|json|ya?ml|py|go|rs|java|toml|sh|c|h|cpp|rb))(?:[:#][Ll]?\d+(?::\d+)?)?`/g
const BARE_PATH_HINT = /(?:^|[\s([{"'])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|md|json|ya?ml|py|go|rs|java|toml|sh|c|h|cpp|rb))(?:[:#][Ll]?\d+(?::\d+)?)(?=[\s)\]}",.;:!?]|$)/gm
const COMMIT_HINT = /\b(?:commit|sha|revision)[: =#]*([0-9a-f]{7,40})\b/gi
// Require an explicit delimiter: a bare "page <word>" is ordinary prose
// ("this page is about…"), not a pointer to a page. Without this a block that
// merely mentions the word "page" would earn EVIDENCE_BONUS and pollute the
// rendered Sources line with anchors like "page is".
const PAGE_HINT = /\bpage(?:[ _-]?id)?\s*[:=#]\s*([A-Za-z0-9_/.-]{2,})/gi
const WIKILINK_PAGE_HINT = /\[\[page:([^\][\s]{1,120})\]\]/gi

function addTerm(terms, term, weight) {
  const clean = String(term ?? '').trim().toLowerCase()
  if (clean.length < 2) return
  terms.set(clean, (terms.get(clean) ?? 0) + weight)
}

/** camelCase / snake_case subwords of an identifier, e.g. trimToBudget → trim, budget. */
function subwordsOf(match) {
  return String(match ?? '')
    .replace(CAMEL_BOUNDARY, '$1 $2')
    .split(/[^A-Za-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]+/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length >= 3)
}

/**
 * Terms from the current turn that a useful recall block should mention.
 * Backticked identifiers and slash-paths are weighted above plain words because
 * they name exact code, not a topic. Compound identifiers also contribute their
 * camelCase/snake_case subwords (with a smaller weight), and a long Chinese run
 * its 2/3-grams: a paragraph that says "budget trimming" or repeats a Chinese
 * phrase is relevant even when the exact token differs.
 */
export function extractTerms(text) {
  const terms = new Map()
  const source = String(text ?? '')
  for (const match of source.matchAll(/[\w@.-]+\/[\w@./-]+/g)) addTerm(terms, match[0], 4)
  for (const match of source.matchAll(/`([^`\n]{2,80})`/g)) addTerm(terms, match[1], 3)
  for (const match of source.matchAll(CODE_TOKEN)) {
    const term = match[0].toLowerCase()
    if (term.length < 3 || STOPWORDS.has(term) || /^\d+$/.test(term)) continue
    addTerm(terms, term, 1)
    if (/[A-Z_$./-]/.test(match[0])) {
      for (const sub of subwordsOf(match[0])) {
        if (sub !== term && !STOPWORDS.has(sub)) addTerm(terms, sub, 0.5)
      }
    }
  }
  for (const match of source.matchAll(CJK_RUN)) {
    addTerm(terms, match[0], 1)
    if (match[0].length >= 4) {
      for (let index = 0; index + 2 <= match[0].length; index += 1) addTerm(terms, match[0].slice(index, index + 2), 0.5)
      for (let index = 0; index + 3 <= match[0].length; index += 1) addTerm(terms, match[0].slice(index, index + 3), 0.5)
    }
  }
  return terms
}

/** The recent non-memory text of a claimed batch, newest message last. */
export function taskContextText(messages, sourceKind, limit = DEFAULT_VIEW_CONTEXT_MESSAGES) {
  const parts = []
  for (let index = messages.length - 1; index >= 0 && parts.length < limit; index -= 1) {
    const message = messages[index]
    if (message?.source?.kind === sourceKind) continue
    if (typeof message?.content === 'string') {
      if (message.content) parts.push(message.content)
      continue
    }
    if (!Array.isArray(message?.content)) continue
    const text = message.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    if (text) parts.push(text)
  }
  return parts.reverse().join('\n')
}

/**
 * Score one block. Overlap is normalized by the square root of the block's size
 * so a long block cannot win on length alone, and a fenced example gets a small
 * bonus: a code sample is more likely to be directly usable than prose.
 */
export function createMatcher(contextText) {
  const terms = extractTerms(contextText)
  if (terms.size === 0) return () => 0
  const compiled = Array.from(terms, ([term, weight]) => ({
    term,
    effectiveWeight: weight * (term.length >= 7 ? 1.5 : 1),
  }))
  return function score(block, precomputedTokens) {
    const haystack = String(block ?? '').toLowerCase()
    let total = 0
    for (const { term, effectiveWeight } of compiled) {
      if (!termMatches(haystack, term)) continue
      total += effectiveWeight
    }
    if (total === 0) return 0
    if (/^\s*(?:```|~~~)/m.test(haystack)) total += 0.25
    const tok = Number.isFinite(precomputedTokens) && precomputedTokens > 0
      ? precomputedTokens
      : estimateTokens(block)
    return total / Math.sqrt(Math.max(1, tok))
  }
}

/** Source pointers embedded in a block, rendered with the block so evidence survives selection. */
export function evidenceHints(block) {
  const hints = []
  const text = String(block ?? '')
  for (const match of text.matchAll(COMMIT_HINT)) hints.push(`commit ${match[1]}`)
  for (const match of text.matchAll(WIKILINK_PAGE_HINT)) hints.push(`page ${match[1]}`)
  for (const match of text.matchAll(PAGE_HINT)) hints.push(`page ${match[1]}`)
  for (const match of text.matchAll(PATH_HINT)) hints.push(`path ${match[1]}`)
  for (const match of text.matchAll(BARE_PATH_HINT)) {
    const prefix = text.slice(Math.max(0, match.index - 8), match.index + 2)
    if (prefix.includes('://')) continue
    hints.push(`path ${match[1]}`)
  }
  return [...new Set(hints)].slice(0, 2)
}

/**
 * A failure lesson without a commit/page/path anchor cannot be checked against
 * the current tree. WikiTrace measured a 6.5% → 4.5% memory-induced degradation
 * after requiring evidence chains; this predicate keeps that rule at injection
 * time too, instead of trusting every confidently worded past failure.
 */
export function needsEvidenceVerification(block, hints = null) {
  const text = String(block ?? '')
  if (!FAILURE_LESSON.test(text)) return false
  const resolved = Array.isArray(hints) ? hints : evidenceHints(text)
  return resolved.length === 0
}

/**
 * Render selected block entries as the markdown payload.
 *
 * Exported for the utility compiler (v0.26): both view policies must render the
 * same block string, and duplicating this join would let the two policies drift
 * apart on the one thing they are supposed to share. `entry.block` is the raw
 * block; the caller is responsible for sorting by `entry.index` first.
 *
 * @param {Array<{block: string}>} kept entries in document order
 * @returns {string} blocks separated by one blank line
 */
export function renderBlocks(kept) {
  return kept.map((entry) => entry.block).join('\n\n')
}

const HEADING_LINE = /^\s{0,3}(#{1,6})[ \t]+(\S.*)$/

/**
 * Split a block's leading heading from its body, if it has one.
 *
 * `bare` is true when the block is only the heading line: such a block names
 * content that was not paid for, so it is never injected on its own and is only
 * mounted above a selected child.
 *
 * @param {string} block
 * @returns {{level: number, title: string, bare: boolean} | null}
 */
export function blockHeading(block) {
  const src = String(block ?? '')
  const nl = src.indexOf('\n')
  const firstLine = (nl === -1 ? src : src.slice(0, nl)).replace(/\r$/, '')
  const match = HEADING_LINE.exec(firstLine)
  if (!match) return null
  return {
    level: match[1].length,
    title: match[2].trim(),
    bare: nl === -1 || src.slice(nl + 1).trim().length === 0,
  }
}

/**
 * Record each block's nearest parent heading.
 *
 * A recall often interleaves headings with the paragraphs under them; once it
 * is split into blocks that context is lost. The parent index lets a child
 * inherit part of its heading's relevance and, when it is selected, mount the
 * heading text so the injected paragraph still says what it is about.
 *
 * Mutates `entries`, setting `heading` and `parentHeadingIdx`; `entries` must
 * carry `index` and `block` in document order. Exported so the utility compiler
 * mounts parent headings with the same rules instead of a second implementation.
 *
 * @param {Array<{index: number, block: string}>} entries
 */
export function annotateHeadings(entries) {
  const stack = []
  for (const entry of entries) {
    entry.heading = blockHeading(entry.block)
    if (entry.heading) {
      while (stack.length > 0 && entries[stack[stack.length - 1]].heading.level >= entry.heading.level) stack.pop()
      entry.parentHeadingIdx = stack.length > 0 ? stack[stack.length - 1] : null
      stack.push(entry.index)
    } else {
      entry.parentHeadingIdx = stack.length > 0 ? stack[stack.length - 1] : null
    }
  }
}

/**
 * Drop any bare heading that no longer has a selected child under it.
 * Loops to a fixed point so nested bare headings unwind cleanly.
 *
 * The input is the already-selected subset, not the original block list, so
 * `parentHeadingIdx` values refer to the full document and a bare heading is
 * kept only when another kept entry names it as its nearest parent. Exported
 * alongside `annotateHeadings` for the utility compiler.
 *
 * @param {Array<object>} entries selected entries in document order
 * @returns {Array<object>} entries without orphaned bare headings
 */
export function pruneBareHeadings(entries) {
  let current = entries
  for (;;) {
    const activeParents = new Set(current.map((entry) => entry.parentHeadingIdx).filter((idx) => idx != null))
    const next = current.filter((entry) => !entry.heading?.bare || activeParents.has(entry.index))
    if (next.length === current.length) return current
    current = next
  }
}

/**
 * Pick blocks worth their tokens.
 *
 * @param {object} options
 * @param {string} options.text raw recall text
 * @param {string} options.contextText text of this turn's non-memory messages
 * @param {number} options.budget token ceiling for the rendered result
 * @param {(text: string) => number} options.count exact token counter
 * @returns {{text: string, blocks: number, kept: number, omitted: number, tokens: number, sources: string[]} | null}
 *   null when the input has a single block (nothing to select) or does not fit
 *   at all; the caller then falls back to ordinary truncation.
 */
export function budgetedView({ text, contextText, budget, count = estimateTokens }) {
  if (!Number.isFinite(budget) || budget <= 0) return null
  const blocks = splitBlocks(String(text ?? ''))
  if (blocks.length <= 1) return null
  const score = createMatcher(contextText)
  const scored = blocks.map((block, index) => {
    const tokens = count(block)
    return { index, block, tokens, score: score(block, Number.isFinite(tokens) && tokens > 0 ? tokens : undefined), weight: 0 }
  })
  annotateHeadings(scored)
  for (const entry of scored) {
    // A child inherits part of its heading's relevance, so a paragraph under a
    // matching heading beats an unrelated paragraph of the same size. Evidence
    // anchors earn WikiTrace's fixed bonus on top of lexical relevance.
    entry.evidence = evidenceHints(entry.block)
    entry.needsVerify = needsEvidenceVerification(entry.block, entry.evidence)
    entry.weight = entry.score + (entry.parentHeadingIdx == null ? 0 : 0.35 * scored[entry.parentHeadingIdx].score)
      + (entry.evidence.length > 0 ? EVIDENCE_BONUS : 0)
  }
  const total = scored.reduce((sum, entry) => sum + entry.tokens, 0)
  const relevant = scored
    .filter((entry) => entry.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index)
  // With no lexical signal at all, keep the prefix: same behaviour as truncation
  // but still measured and labelled, so a caller can tell the two modes apart.
  const chosen = new Map()
  let used = 0
  const add = (entry) => {
    if (!chosen.has(entry.index)) {
      chosen.set(entry.index, entry)
      used += entry.tokens
    }
  }
  if (relevant.length > 0) {
    for (const entry of relevant) {
      // A bare heading is never injected on its own: it names content that was
      // not paid for. It is mounted below when one of its children is selected.
      if (entry.heading?.bare) continue
      const needed = []
      if (!chosen.has(entry.index)) needed.push(entry)
      let parentIdx = entry.parentHeadingIdx
      const seenParents = new Set()
      while (parentIdx != null && !seenParents.has(parentIdx)) {
        seenParents.add(parentIdx)
        if (!chosen.has(parentIdx)) needed.push(scored[parentIdx])
        parentIdx = scored[parentIdx].parentHeadingIdx
      }
      if (needed.reduce((sum, item) => sum + item.tokens, 0) + used > budget) continue
      for (const item of needed) add(item)
    }
  } else {
    for (const entry of scored) {
      if (used + entry.tokens > budget) continue
      add(entry)
    }
  }
  if (chosen.size === 0) return null

  let kept = pruneBareHeadings([...chosen.values()].sort((a, b) => a.index - b.index))
  if (kept.length === 0) return null
  const collectSources = (entries) => [...new Set(entries.flatMap((entry) => entry.evidence ?? evidenceHints(entry.block)))].slice(0, 6)
  const needsVerification = (entries) => entries.some((entry) => Boolean(entry.needsVerify))
  const footerOf = () => {
    const sources = collectSources(kept)
    const sourceNote = sources.length > 0 ? `\nSources: ${sources.join('; ')}` : ''
    const verifyNote = needsVerification(kept)
      ? '\nVerify: an unanchored failure lesson is included — check current code/tests before acting.'
      : ''
    return `\n\n…[dsh-hindsight-tuner: budgeted view kept ${kept.length} of ${scored.length} blocks (~${kept.reduce((sum, entry) => sum + entry.tokens, 0)} of ~${total} tokens).${sourceNote}${verifyNote} Ask Hindsight for the full recall explicitly if you need the rest.]`
  }
  let rendered = `${renderBlocks(kept)}${footerOf()}`
  let renderedTokens = count(rendered)
  // The footer and source notes are part of the payload, so re-check the hard
  // ceiling and give blocks up (lowest weight first) until the result fits,
  // pruning any bare heading orphaned by dropping its children.
  while (renderedTokens > budget && kept.length > 0) {
    let dropIdx = 0
    for (let i = 1; i < kept.length; i += 1) {
      if (
        kept[i].weight < kept[dropIdx].weight
        || (kept[i].weight === kept[dropIdx].weight && kept[i].index > kept[dropIdx].index)
      ) {
        dropIdx = i
      }
    }
    kept.splice(dropIdx, 1)
    kept = pruneBareHeadings(kept)
    if (kept.length === 0) return null
    rendered = `${renderBlocks(kept)}${footerOf()}`
    renderedTokens = count(rendered)
  }
  if (kept.length === 0) return null
  return {
    text: rendered,
    blocks: scored.length,
    kept: kept.length,
    omitted: scored.length - kept.length,
    tokens: renderedTokens,
    sources: collectSources(kept),
    verificationNeeded: needsVerification(kept),
  }
}

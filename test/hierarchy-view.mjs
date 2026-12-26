/**
 * Tests for the v0.72 hierarchy-aware context compiler.
 *
 * Pins the parts a later ablation has to be able to trust:
 *   - query grain selects the documented component weights;
 *   - a parent contributes decayed semantic, nearer ancestors more;
 *   - several hot children promote their parent;
 *   - expansion and ancestor mounting stay inside the seed's version and acl;
 *   - the rendered context is a tree, not a flat chunk list;
 *   - the default view policy is still truncate, and budgeted/utility output
 *     is not relabelled.
 *
 * Scratch DSH_HOME only. No daemon, no network, no embeddings.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-hierarchy-'))
process.env.DSH_HOME = scratch
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
delete process.env.HINDSIGHT_TUNER_VIEW_POLICY

const {
  CHILD_SUPPORT_MIN_COUNT,
  CHILD_SUPPORT_MIN_SEMANTIC,
  COMPONENT_KEYS,
  DEFAULT_COMPONENT_WEIGHTS,
  DEFAULT_JOINT_WEIGHTS,
  DEFAULT_MAX_ANCESTOR_DEPTH,
  DEFAULT_PARENT_DECAY,
  HIT_SEMANTIC_FLOOR,
  HIT_DESCENDANT_FACTOR,
  MAX_CANDIDATE_NODES,
  READ_AHEAD_CAP,
  MAX_EVIDENCE_FLOOR_PCT,
  EVIDENCE_RANKS,
  hasNegationCue,
  slimBody,
  slimList,
  stripEvidenceScoreMarkers,
  MAX_EXPANSION_NODES,
  STALE_PENALTY,
  HIERARCHY_RETRIEVAL_VERSION,
  HIERARCHY_VIEW_VERSION,
  QUERY_GRAINS,
  classifyQueryGrain,
  componentWeightsFor,
  annotateParentContext,
  composeHierarchySections,
  expandPageHits,
  fuseHierarchyChannels,
  parentContextLine,
  hierarchyView,
  indexPageTree,
  planHierarchyRetrieval,
  planRelatedReads,
  retainExpandedPages,
  stripFrontmatter,
  nodesFromMarkdown,
  normalizeHierarchyNodes,
  sameConstraint,
  scoreHierarchyNodes,
} = await import('../lib/retrieval/hierarchy.js')
const { estimateTokens } = await import('../lib/tokens.js')
const { flushJournal } = await import('../lib/log.js')
const { createGovernor } = await import('../lib/governor.js')
const { apply, normalizeConfig } = await import('../index.js')
const { validateSettings } = await import('../lib/validate.js')

process.on('exit', () => {
  try { flushJournal() } catch { /* diagnostics only */ }
  rmSync(scratch, { recursive: true, force: true })
})

function check(name, body) {
  try {
    body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

const ZERO_JOINT = {
  semantic: 1,
  hierarchy: 0,
  parent: 0,
  graph: 0,
  evidence: 0,
  freshness: 0,
  redundancy: 0,
  support: 0,
}

function unitScores(content, rest = {}) {
  return { content, path: 0, summary: 0, context: 0, ...rest }
}

check('grain and component weights follow the query, not the document', () => {
  assert.deepEqual(QUERY_GRAINS, ['fact', 'summary', 'relation'])
  assert.equal(classifyQueryGrain('KV Cache 迁移需要传输哪些数据？'), 'fact')
  assert.equal(classifyQueryGrain('概括推理优化的整体技术方向'), 'summary')
  assert.equal(classifyQueryGrain('KV Cache Migration 和 P/D 分离的关系'), 'relation')
  assert.equal(classifyQueryGrain('这个服务依赖哪些其它服务？'), 'relation')
  assert.equal(classifyQueryGrain('不要依赖本地ollama'), 'fact', 'a directive using 依赖 is not a relation question')
  assert.equal(classifyQueryGrain('删除多余依赖的插件'), 'fact', 'the noun 依赖 in a command is not a relation question')
  assert.equal(classifyQueryGrain('概括一下需要哪些参数'), 'fact', 'a concrete fact cue beats a summary cue')
  assert.equal(classifyQueryGrain('全面审查这个插件的设计和实现，继续提升检索质量'), 'summary', 'a broad review/design question takes the upper layer')
  assert.equal(classifyQueryGrain('深入分析当前插件真实的运行状况'), 'summary', 'a status review is an overview')
  assert.equal(classifyQueryGrain('全面审查这个插件现在还有哪些设计问题？'), 'summary', '有哪些 alone does not force a fact grain')
  assert.equal(classifyQueryGrain('全面审查时具体哪些参数需要改？'), 'fact', 'a concrete parameter question stays fact')
  assert.equal(classifyQueryGrain('这个bug的修复方案是什么？'), 'fact', '方案 alone is not a review cue')
  assert.equal(classifyQueryGrain('What does HTTP status code 429 mean?'), 'fact', 'status is not a summary cue')
  assert.equal(classifyQueryGrain('这个架构用了哪些库？'), 'fact', 'architecture alone does not imply an overview question')
  assert.equal(classifyQueryGrain('How do I design a retry policy?'), 'fact', 'design alone is not a review cue')
  assert.equal(classifyQueryGrain('Review the architecture and design of the cache'), 'summary')
  assert.equal(classifyQueryGrain('Fix the failing test in budget accounting'), 'fact', 'an ordinary debugging prompt stays fact')
  assert.deepEqual(componentWeightsFor('fact'), { ...DEFAULT_COMPONENT_WEIGHTS.fact })
  assert.deepEqual(componentWeightsFor('summary'), { content: 0.25, path: 0.25, summary: 0.4, context: 0.1 })
  assert.deepEqual(componentWeightsFor('relation'), { content: 0.35, path: 0.15, summary: 0.15, context: 0.35 })
  assert.equal(DEFAULT_PARENT_DECAY, 0.6)
  assert.equal(DEFAULT_JOINT_WEIGHTS.freshness, 0, 'freshness is reserved, not invented')
  assert.equal(HIERARCHY_VIEW_VERSION, 'dsh-hindsight-tuner/hierarchy-view@1')
  assert.equal(normalizeConfig({}, {}).viewPolicy, 'truncate', 'hierarchy does not change the default')
})

check('parent score decays with hop distance', () => {
  const nodes = normalizeHierarchyNodes([
    { nodeId: 'root', title: 'Inference', text: 'root', scores: unitScores(1) },
    { nodeId: 'mid', parentId: 'root', title: 'KV Cache', text: 'mid', scores: unitScores(0.5) },
    { nodeId: 'leaf', parentId: 'mid', title: 'Migration', text: 'leaf', scores: unitScores(0) },
  ])
  const scored = scoreHierarchyNodes({
    nodes,
    contextText: 'unused because scores are supplied',
    grain: 'fact',
    componentWeights: { content: 1, path: 0, summary: 0, context: 0 },
    jointWeights: ZERO_JOINT,
    parentDecay: 0.5,
  })
  const leaf = scored.find((node) => node.nodeId === 'leaf')
  const mid = scored.find((node) => node.nodeId === 'mid')
  // (0.5^1 * 0.5 + 0.5^2 * 1) / (0.5 + 0.25) = 0.5 / 0.75
  assert.ok(Math.abs(leaf.parentScore - (0.5 / 0.75)) < 1e-9, `leaf parentScore ${leaf.parentScore}`)
  assert.ok(Math.abs(mid.parentScore - 1) < 1e-9, 'the nearest ancestor is the whole parent term')
  assert.ok(leaf.parentScore < mid.parentScore, 'a farther ancestor contributes less')
})

check('hierarchy retrieval plans both altitudes and does not override an opt-out', () => {
  const fact = planHierarchyRetrieval({ promptText: 'KV Cache 迁移需要传输哪些数据', mode: 'pages', recallMaxTokens: 1500, deadlineMs: 7000 })
  assert.equal(fact.action, 'hierarchy')
  assert.equal(fact.grain, 'fact')
  assert.deepEqual(fact.channels, ['recall', 'pages'])
  assert.equal(fact.policyVersion, HIERARCHY_RETRIEVAL_VERSION)
  assert.equal(fact.budgetTokens, 1500)
  assert.equal(fact.recallBudget, 1500, 'a fact question keeps the full recall budget')
  const review = planHierarchyRetrieval({ promptText: '全面审查这个插件的设计和实现，继续提升检索质量', recallMaxTokens: 2000 })
  assert.equal(review.grain, 'summary', 'a broad review prompt reads pages first')
  assert.deepEqual(review.channels, ['pages', 'recall'])
  assert.equal(review.recallBudget, 1000, 'a summary-grain recall keeps half the budget as the safety net')
  const continuedReview = planHierarchyRetrieval({ promptText: '全面审查这个插件的设计和实现，继续提升检索质量\n继续优化和提升', recallMaxTokens: 2000 })
  assert.equal(continuedReview.grain, 'summary', 'a continuation inherits the review task grain through the enriched query')
  assert.equal(planHierarchyRetrieval({ promptText: '概括一下', recallMaxTokens: 600 }).recallBudget, 600, 'a small recall budget is not raised to 400')
  // Read-ahead is opt-in: a fact question may read more than it injects, and the
  // cap keeps a large configured budget from turning one read into many.
  assert.equal(READ_AHEAD_CAP, 4000)
  assert.equal(planHierarchyRetrieval({ promptText: 'KV Cache 迁移需要传输哪些数据' }).recallBudget, 2000, 'off by default')
  assert.equal(
    planHierarchyRetrieval({ promptText: 'KV Cache 迁移需要传输哪些数据', readAhead: true }).recallBudget,
    4000,
    'read-ahead doubles a fact read',
  )
  assert.equal(
    planHierarchyRetrieval({ promptText: 'KV Cache 迁移需要传输哪些数据', recallMaxTokens: 3000, readAhead: true }).recallBudget,
    4000,
    'the read-ahead cap holds',
  )
  assert.equal(
    planHierarchyRetrieval({ promptText: '概括推理优化的整体技术方向', readAhead: true }).recallBudget,
    1000,
    'read-ahead does not change the summary halving',
  )
  // Admission knobs: both ship off, and the reserve never empties the payload.
  assert.equal(MAX_EVIDENCE_FLOOR_PCT, 60)
  assert.deepEqual(EVIDENCE_RANKS, ['overlap', 'idf', 'semantic'])
  const reservedText = ['## Page (pageId: p1)', '', '路径：Root/Page', '', '证据：迁移需要传输块表。', '', '迁移需要传输块表，正文说明。'].join('\n')
  const full = hierarchyView({ text: reservedText, contextText: '迁移需要传输哪些数据', budget: 300, count: estimateTokens })
  const reserved = hierarchyView({ text: reservedText, contextText: '迁移需要传输哪些数据', budget: 300, count: estimateTokens, evidenceFloorPct: 40 })
  assert.equal(full.text, reserved.text, 'the reserve does not change a payload that already fits')
  const tight = hierarchyView({ text: reservedText, contextText: '迁移需要传输哪些数据', budget: 120, count: estimateTokens, evidenceFloorPct: 40 })
  assert.ok(tight && tight.evidence.kept >= 1, 'a tight reserve still delivers its evidence')
  const summary = planHierarchyRetrieval({ promptText: '概括推理优化的整体技术方向' })
  assert.equal(summary.grain, 'summary')
  assert.equal(summary.recallBudget, 1000, 'a summary question halves a large recall budget')
  assert.deepEqual(summary.channels, ['pages', 'recall'])
  const relation = planHierarchyRetrieval({ promptText: 'KV Cache Migration 和 P/D 分离的关系' })
  assert.equal(relation.grain, 'relation')
  assert.equal(relation.recallBudget, 2000, 'a relation question keeps the full recall budget')
  assert.deepEqual(relation.channels, ['pages', 'recall'])
  assert.equal(planHierarchyRetrieval({ promptText: 'Debug this', mode: 'none' }).action, 'none')
  assert.equal(planHierarchyRetrieval({ promptText: '概括一下', mode: 'reflect' }).action, 'reflect')
  assert.deepEqual(fact, planHierarchyRetrieval({ promptText: 'KV Cache 迁移需要传输哪些数据', mode: 'pages', recallMaxTokens: 1500, deadlineMs: 7000 }))
})

check('page-tree expansion mounts ancestors and refuses a stale neighbour', () => {
  const pages = indexPageTree([
    {
      id: 'folder',
      name: 'AI Infra',
      kind: 'folder',
      children: [
        {
          id: 'inference',
          name: 'Inference',
          kind: 'page',
          children: [
            {
              id: 'kv',
              name: 'KV Cache',
              kind: 'page',
              children: [
                { id: 'migration', name: 'Migration', kind: 'page' },
                { id: 'old', name: 'Old Migration', kind: 'page', is_stale: true },
              ],
            },
            { id: 'scheduling', name: 'Scheduling', kind: 'page' },
          ],
        },
      ],
    },
  ])
  const migration = pages.find((page) => page.id === 'migration')
  assert.equal(migration.parentId, 'kv')
  assert.equal(migration.path, 'AI Infra/Inference/KV Cache/Migration')
  assert.equal(pages.some((page) => page.id === 'folder'), false, 'a folder is a path segment, not a page')

  const fact = expandPageHits({ pages, hitIds: ['migration'], grain: 'fact' })
  assert.deepEqual(fact.seeds, ['migration'])
  assert.deepEqual(fact.expanded, ['kv', 'inference'])
  assert.equal(fact.expanded.includes('old'), false)
  assert.equal(fact.expanded.includes('scheduling'), false, 'a fact question does not pull siblings')

  const summary = expandPageHits({ pages, hitIds: ['kv'], grain: 'summary' })
  assert.deepEqual(summary.expanded, ['inference', 'scheduling'])
  assert.equal(summary.expanded.includes('old'), false, 'a stale child is not a sibling expansion')
  assert.equal(summary.expanded.includes('migration'), false, 'summary expansion does not pull children')
})

check('a hydrated parent supplies one context line and nothing else is copied', () => {
  const long = `推理页面统管缓存。${'缓存'.repeat(200)}`
  assert.equal(parentContextLine(`路径：Inference\n\n${long}`, 24).length, 24)
  assert.equal(parentContextLine('路径：Inference\n# 标题'), '')
  assert.equal(
    parentContextLine('version: 1\nacl: team\n关联：别的页\n父页：推理页面统管缓存。'),
    '父页：推理页面统管缓存。',
  )
  assert.equal(parentContextLine('version: 1\nacl: team'), '')
  // A real Hindsight page opens with YAML frontmatter. Its `---` fence is not
  // a sentence, and its fields are bookkeeping rather than memory.
  const page = [
    '---',
    'id: "kp-1"',
    'type: "page"',
    'title: "Key Decisions"',
    'description: "Trade-offs recorded for this repo."',
    '---',
    '',
    '父页：推理页面统管缓存。',
  ].join('\n')
  assert.equal(parentContextLine(page), '父页：推理页面统管缓存。')
  assert.equal(stripFrontmatter(page).startsWith('父页：'), true)
  assert.equal(stripFrontmatter('没有 frontmatter 的正文。'), '没有 frontmatter 的正文。')
  assert.equal(stripFrontmatter('---\nid: "x"\n没闭合'), '---\nid: "x"\n没闭合', 'an unterminated block is left alone')
  const section = composeHierarchySections([{ id: 'kp-1', title: 'Key Decisions', body: page }], 1_000_000)[0]
  assert.equal(section.includes('type: "page"'), false, 'frontmatter is not injected as content')
  assert.match(section, /父页：推理页面统管缓存/)
  const items = annotateParentContext([
    { id: 'inference', body: '父页：推理页面统管缓存。' },
    { id: 'kv', body: '子页：迁移需要传输块表。' },
    { id: 'orphan', body: '没有父页。' },
  ], new Map([['kv', 'inference'], ['orphan', 'missing']]))
  assert.equal(items[1].parentSummary, '父页：推理页面统管缓存。')
  assert.equal(items[0].parentSummary, undefined, 'a root page does not invent a parent')
  assert.equal(items[2].parentSummary, undefined)
  const child = {
    id: 'kv',
    title: 'KV Cache',
    path: 'Inference/KV Cache',
    body: '子页：迁移需要传输块表。',
    parentId: 'inference',
    parentSummary: '父页：推理页面统管缓存。',
  }
  const parent = { id: 'inference', title: 'Inference', path: 'Inference', body: '父页：推理页面统管缓存。' }
  const both = composeHierarchySections([child, parent], 1_000_000).join('\n\n')
  const childAt = both.indexOf('## KV Cache')
  const parentAt = both.indexOf('## Inference')
  assert.ok(childAt >= 0 && parentAt > childAt)
  assert.equal(both.slice(childAt, parentAt).includes('上级：'), false, 'the parent section makes the copied line redundant')
  const childAlone = composeHierarchySections([child], 1_000_000)[0]
  const tight = composeHierarchySections([child, parent], childAlone.length + 1).join('\n\n')
  assert.match(tight, /上级：父页：推理页面统管缓存/)
  assert.equal(tight.includes('## Inference'), false, 'a dropped parent stays available as one line on the child')
})

check('one oversized page does not hide a later page that still fits', () => {
  const child = {
    id: 'kv',
    title: 'KV Cache',
    body: '迁移需要传输块表。',
    parentId: 'inference',
    parentSummary: '推理页面统管缓存。',
  }
  const huge = { id: 'inference', title: 'Inference', body: '父页。'.repeat(80) }
  const later = {
    id: 'blocks',
    title: 'Blocks',
    body: '块表属于这一版。',
    parentId: 'inference',
    parentSummary: '推理页面统管缓存。',
  }
  const childSection = composeHierarchySections([child], 1_000_000)[0]
  const laterSection = composeHierarchySections([later], 1_000_000)[0]
  const text = composeHierarchySections(
    [child, huge, later],
    childSection.length + laterSection.length + 8,
  ).join('\n\n')
  assert.match(text, /迁移需要传输块表/)
  assert.match(text, /块表属于这一版/)
  assert.equal(text.includes('父页。父页'), false, 'the oversized page is skipped')
  assert.match(text, /上级：推理页面统管缓存/)
  assert.equal(composeHierarchySections([huge], 10).length, 1, 'the first page is kept even when it alone exceeds the ceiling')
})

check('a parent line does not crowd out a parent section that fits', () => {
  const child = {
    id: 'kv',
    title: 'KV Cache',
    path: 'Inference/KV Cache',
    body: '子页：迁移需要传输块表。',
    parentId: 'inference',
    parentSummary: '父页：推理页面统管缓存。',
  }
  const parent = {
    id: 'inference',
    title: 'Inference',
    path: 'Inference',
    body: '父页：推理页面统管缓存。',
  }
  const bareChild = composeHierarchySections([{ ...child, parentSummary: '' }], 1_000_000)[0]
  const parentSection = composeHierarchySections([parent], 1_000_000)[0]
  const text = composeHierarchySections(
    [child, parent],
    bareChild.length + parentSection.length + 4,
  ).join('\n\n')
  assert.match(text, /## KV Cache/)
  assert.match(text, /## Inference/)
  assert.equal(text.includes('上级：'), false, 'the parent section is in the payload, so the stand-in line is not reserved')
})

check('an explicit grain beats an older relation cue in the context', () => {
  const context = '概括 KV Cache Migration 和 P/D 分离的关系\nKV Cache 迁移需要传输哪些数据'
  const text = [
    '## KV Cache',
    '',
    '迁移需要传输块表。',
    '',
    '## Scheduling',
    '',
    '调度器和迁移无关。',
  ].join('\n')
  const mixed = hierarchyView({ text, contextText: context, budget: 220, count: estimateTokens })
  const current = hierarchyView({ text, contextText: context, grain: 'fact', budget: 220, count: estimateTokens })
  assert.match(mixed.text, /grain relation/)
  assert.match(current.text, /grain fact/)
  assert.match(current.text, /content 0\.7/)
})

check('a stale page keeps its text and loses a fixed joint penalty', () => {
  const query = '迁移需要传输哪些数据'
  const fresh = scoreHierarchyNodes({
    nodes: nodesFromMarkdown('## KV Cache\n\n迁移需要传输块表。'),
    contextText: query,
  })
  const stale = scoreHierarchyNodes({
    nodes: nodesFromMarkdown('## KV Cache\n\n过期：是\n\n迁移需要传输块表。'),
    contextText: query,
  })
  const freshBody = fresh[fresh.length - 1]
  const staleBody = stale[stale.length - 1]
  assert.equal(freshBody.freshness, 0)
  assert.equal(staleBody.freshness, 0, 'a stale flag is not a measured age')
  assert.ok(staleBody.joint < freshBody.joint)
  assert.ok(Math.abs((freshBody.joint - staleBody.joint) - 0.35) < 1e-9)
  const view = hierarchyView({
    text: [
      '## KV Cache',
      '',
      '路径：Inference/KV Cache',
      '',
      '过期：是',
      '',
      '上级：推理页面统管缓存。',
      '',
      '证据：块表在传输清单里。',
      '',
      '迁移需要传输块表。',
      '',
      '## Scheduling',
      '',
      '调度器与此无关。',
    ].join('\n'),
    contextText: query,
    budget: 400,
    count: estimateTokens,
  })
  assert.ok(view, 'a stale page still renders')
  assert.match(view.text, /路径：Inference\/KV Cache/)
  assert.match(view.text, /过期：是/)
  assert.match(view.text, /上级：推理页面统管缓存/)
  assert.match(view.text, /证据：块表在传输清单里/)
  assert.match(view.text, /证据：块表在传输清单里/)
  assert.equal(view.text.includes('调度器与此无关'), false)
  const body = nodesFromMarkdown([
    '## KV Cache',
    '',
    '路径：Inference/KV Cache',
    '',
    '迁移需要传输块表。',
  ].join('\n')).find((node) => String(node.body).includes('迁移需要传输块表'))
  assert.equal(body.path, 'Inference/KV Cache', 'a paragraph keeps its heading path instead of appending itself')
  const heading = nodesFromMarkdown([
    '## KV Cache',
    '',
    '路径：Inference/KV Cache',
    '',
    '迁移需要传输块表。',
  ].join('\n')).find((node) => node.heading)
  assert.equal(heading.path, 'Inference/KV Cache', 'the page keeps the path it named')
})

check('a paragraph is content, not a title or a path segment', () => {
  const paragraph = 'The recorded decisions for this repo cluster around three trade-offs and were settled after a long discussion that named each one in turn.'.repeat(2)
  const nodes = nodesFromMarkdown([
    '## Key Decisions',
    '',
    paragraph,
  ].join('\n'))
  const body = nodes.find((node) => String(node.body).includes('cluster around three trade-offs'))
  assert.ok(body.title.length <= 60, `a body title stays short, got ${body.title.length}`)
  assert.match(body.title, /…$/, 'a long label is cut, not pasted whole')
  assert.equal(body.path, 'Key Decisions', 'the path is the heading, not the sentence')
  assert.equal(String(body.body).length > 200, true, 'the full text is still there to read')
})

check('a body heading that repeats the section title is not a second root', () => {
  const page = [
    '---',
    'id: "kp-1"',
    'title: "Key Decisions"',
    '---',
    '',
    '# Key Decisions — dsh-hindsight-tuner',
    '',
    '正文第一段。',
  ].join('\n')
  const section = composeHierarchySections([{ id: 'kp-1', title: 'Key Decisions', path: 'Key Decisions', body: page }], 1_000_000)[0]
  assert.equal(/^#\s+Key Decisions/m.test(section), false, 'the duplicate H1 is dropped')
  const nodes = nodesFromMarkdown(section)
  assert.equal(nodes.filter((node) => node.heading).length, 1, 'one heading, one root')
  assert.match(nodes[0].title, /\(pageId: kp-1\)/, 'the section heading keeps the page id')
  assert.match(section, /正文第一段/)
})

check('a long evidence line does not push the matching fact out of the budget', () => {
  const text = [
    '## KV Cache',
    '',
    `证据：${'无关证据'.repeat(80)}`,
    '',
    '迁移需要传输块表。',
    '',
    '## Scheduling',
    '',
    '调度器与此无关。',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 120,
    count: estimateTokens,
  })
  assert.ok(view, 'the fact still renders')
  assert.match(view.text, /迁移需要传输块表/)
  assert.equal(view.text.includes('无关证据'), false, 'evidence that does not fit is dropped before the fact')
})

check('one long evidence bullet does not hide a later short one', () => {
  const text = [
    '## KV Cache',
    '',
    '证据：',
    `- ${'无关证据'.repeat(40)}`,
    '- 块表在传输清单里。',
    '',
    '迁移需要传输块表。',
    '',
    '## Scheduling',
    '',
    '调度器与此无关。',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 160,
    count: estimateTokens,
  })
  assert.ok(view, 'the fact still renders')
  assert.match(view.text, /迁移需要传输块表/)
  assert.match(view.text, /证据：块表在传输清单里/)
  assert.equal(view.text.includes('无关证据'), false)
})

check('a tight budget keeps the evidence bullet that matches the question', () => {
  const text = [
    '## KV Cache',
    '',
    '证据：',
    '- 调度器今天没有变化。',
    '- 迁移清单还提到块表。',
    '',
    '迁移需要传输块表。',
    '',
    '## Scheduling',
    '',
    '调度器与此无关，这段只是占位。'.repeat(8),
  ].join('\n')
  const tight = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 105,
    count: estimateTokens,
  })
  assert.ok(tight, 'the page still renders')
  assert.match(tight.text, /迁移需要传输块表/)
  assert.match(tight.text, /证据：迁移清单还提到块表/)
  assert.equal(tight.text.includes('调度器今天没有变化'), false, 'the unrelated bullet loses when only one fits')
  const loose = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 400,
    count: estimateTokens,
  })
  assert.match(loose.text, /证据：迁移清单还提到块表/)
  assert.match(loose.text, /证据：调度器今天没有变化/, 'both bullets stay when the budget holds them')
})

check('an expanded page stays only when it shares the seed version and acl', () => {
  const items = [
    { id: 'kv', body: 'version: 1\nacl: team\n迁移需要传输块表。' },
    { id: 'inference', expanded: true, body: 'version: 9\nacl: team\n父页不该出现。' },
    { id: 'blocks', expanded: true, body: 'version: 1\nacl: team\n块表属于这一版。' },
    { id: 'secret', expanded: true, body: 'version: 1\nacl: other\n别的权限不该出现。' },
  ]
  const parentIds = new Map([
    ['kv', 'inference'],
    ['blocks', 'kv'],
    ['secret', 'kv'],
    ['inference', null],
  ])
  const kept = retainExpandedPages(items, parentIds)
  assert.deepEqual(kept.map((item) => item.id), ['kv', 'blocks'])
})

check('a related page is read only when the tree has it and the seed constraint matches', () => {
  const pages = [
    { id: 'kv', name: 'KV Cache', path: 'Inference/KV Cache', stale: false },
    { id: 'schedule', name: 'Scheduling', path: 'Inference/Scheduling', stale: false },
    { id: 'old', name: 'Old', path: 'Inference/Old', stale: true },
    { id: 'secret', name: 'Secret', path: 'Inference/Secret', stale: false },
  ]
  const items = [
    { id: 'kv', body: 'version: 1\n关联：Scheduling, Old, Secret, missing\n迁移需要传输块表。' },
  ]
  const planned = planRelatedReads({ pages, items, limit: 2 })
  assert.deepEqual(planned.map((item) => item.id), ['schedule', 'secret'])
  const kept = retainExpandedPages([
    ...items,
    { id: 'schedule', expanded: true, relatedFrom: 'kv', body: 'version: 1\n调度页。' },
    { id: 'secret', expanded: true, relatedFrom: 'kv', body: 'version: 9\n不该出现。' },
  ], new Map())
  assert.deepEqual(kept.map((item) => item.id), ['kv', 'schedule'])
})

check('a multi-line body keeps every line under its node', () => {
  const text = [
    '## Key Decisions (pageId: kp-1)',
    '',
    '### Auto-tune',
    '',
    '结论一。',
    '结论二。',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '自动调参的结论', budget: 400, count: estimateTokens })
  assert.ok(view)
  const lines = view.text.split('\n')
  const first = lines.findIndex((line) => line.includes('结论一。'))
  const second = lines.findIndex((line) => line.includes('结论二。'))
  assert.ok(first >= 0 && second === first + 1, 'the second line follows the first')
  assert.equal(/^\S/.test(lines[second]), false, 'a continuation line is never at column zero')
  assert.equal(
    lines[second].match(/^ */)[0].length,
    lines[first].match(/^ */)[0].length,
    'both lines share the same indent',
  )
})

check('a body section stays inside the page it came from', () => {
  const body = ['## Standing decision', '', '这条决定保留。', '', '```sh', '# 注释不是标题', '```'].join('\n')
  const section = composeHierarchySections([{ id: 'kp-1', title: 'Key Decisions', path: 'Key Decisions', body }], 1_000_000)[0]
  const nodes = nodesFromMarkdown(section)
  const roots = nodes.filter((node) => !node.parentId)
  assert.equal(roots.length, 1, 'one page is one root')
  assert.match(roots[0].title, /\(pageId: kp-1\)/)
  const inner = nodes.find((node) => node.heading && node.title === 'Standing decision')
  assert.equal(inner.parentId, roots[0].nodeId, 'the body section hangs under its page')
  assert.equal(inner.path, 'Key Decisions/Standing decision')
  assert.match(section, /# 注释不是标题/, 'a comment inside a fence is not demoted')
})

check('the footer reports the payload it actually rendered', () => {
  const text = [
    '## KV Cache',
    '',
    '证据：',
    '- 块表在传输清单里。',
    '- 迁移还需要索引。',
    '',
    '迁移需要传输块表。',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 400, count: estimateTokens })
  assert.ok(view)
  assert.match(view.text, /证据：块表在传输清单里/)
  const shown = Number(/\(~(\d+) of ~\d+ tokens/.exec(view.text)[1])
  const body = view.text.slice(0, view.text.indexOf('\n\n…[dsh-hindsight-tuner:'))
  assert.equal(shown, estimateTokens(body), 'the reported number is the rendered body, evidence included')
})

check('page evidence sits under the page, not under its last subsection', () => {
  const pages = [
    '## Key Decisions (pageId: kp-1)',
    '',
    '路径：Key Decisions',
    '',
    '测量方法在这里定。',
    '',
    '## Measurement decision',
    '',
    '测量方法的补充说明。',
  ].join('\n')
  const recall = ['## Hindsight recalled memories', '- [fact] 测量方法在这里定，这条是页面级证据。'].join('\n')
  const fused = fuseHierarchyChannels({ pagesText: pages, recallText: recall })
  assert.equal(fused.attached, 1)
  const view = hierarchyView({ text: fused.text, contextText: '测量方法在哪里定的', budget: 400, count: estimateTokens })
  assert.ok(view)
  const lines = view.text.split('\n')
  const pageAt = lines.findIndex((line) => line.startsWith('主题：Key Decisions'))
  const evidenceAt = lines.findIndex((line) => /证据：.*测量方法在这里定/.test(line))
  assert.ok(pageAt >= 0 && evidenceAt > pageAt, 'the evidence is under the page')
  assert.equal(lines[evidenceAt].match(/^ */)[0].length, 2, 'it sits one level under the page')
  const subAt = lines.findIndex((line) => line.startsWith('主题：Measurement decision'))
  assert.ok(subAt === -1 || subAt > evidenceAt, 'a later subsection does not take the page evidence')
  assert.match(view.text, /kept \d+ of \d+ nodes \(~\d+ of ~\d+ tokens/, 'the total is never smaller than the part kept')
  const [, keptTokens, totalTokens] = /\(~(\d+) of ~(\d+) tokens/.exec(view.text)
  assert.ok(Number(totalTokens) >= Number(keptTokens))
})

check('a bullet block is not labelled 摘要', () => {
  const text = [
    '## Key Decisions (pageId: kp-1)',
    '',
    '- [experience] 一条经验事实。',
    '- [observation] 另一条观察。',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '经验事实', budget: 400, count: estimateTokens })
  assert.ok(view)
  assert.equal(view.text.includes('摘要：- [experience]'), false)
  assert.match(view.text, /- \[experience\] 一条经验事实。/)
})

check('evidence from a page that did not fit is not lost', () => {
  const huge = '无关的长页面内容。'.repeat(300)
  const text = [
    '## Small (pageId: p1)',
    '',
    '迁移需要传输块表。',
    '',
    '## Huge (pageId: p2)',
    '',
    `路径：${'很长的路径段/'.repeat(60)}`,
    '',
    '证据：',
    '- 迁移清单还提到块表要一起传。',
    '',
    huge,
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 200, count: estimateTokens })
  assert.ok(view)
  assert.match(view.text, /迁移清单还提到块表要一起传/, 'the fact survives its page')
  assert.match(view.text, /未挂接证据/)
  assert.equal(view.text.includes('无关的长页面内容'), false, 'the oversized page itself is still dropped')
  assert.equal(view.reasons.unattached, 1)
  assert.equal(view.evidence.kept, 1, 'the rescued line is counted as delivered')
  assert.equal(view.evidence.rescued, 1, 'and as rescued rather than attached to its page')
  const [, kept, total] = /kept (\d+) of (\d+) nodes/.exec(view.text)
  assert.equal(Number(kept) <= Number(total), true, 'the rescued section is counted in the total')
})

check('a page bought for its evidence is dropped when no line of it fits', () => {
  const text = [
    '## Small (pageId: p1)',
    '',
    '迁移需要传输块表。',
    '',
    '## Huge (pageId: p2)',
    '',
    '证据：',
    `- ${'无关的长证据。'.repeat(400)}`,
    '',
    '正文。',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 120, count: estimateTokens })
  assert.ok(view)
  assert.match(view.text, /迁移需要传输块表/)
  assert.equal(view.text.includes('## Huge'), false, 'no title with nothing under it')
  assert.equal(view.text.includes('无关的长证据'), false)
})

check('fused evidence lands after the control lines, one block per fact', () => {
  // The composer writes path, hit and stale before the body; control lines are
  // honoured only until content starts, so evidence must be inserted after them.
  // Each fact is its own block: a single multi-line block is split by the block
  // reader on long lines and every line after the first loses its prefix.
  const pages = [
    '## Records (pageId: p1)',
    '',
    '路径：Root/Records',
    '',
    '过期：是',
    '',
    '块表和索引都在迁移清单里。',
  ].join('\n')
  const recall = ['## Hindsight recalled memories', '- [fact] 块表在传输清单里。', '- [fact] 迁移需要校验索引。'].join('\n')
  const fused = fuseHierarchyChannels({ pagesText: pages, recallText: recall })
  assert.equal(fused.attached, 2)
  const order = fused.text.split('\n\n').map((block) => block.split('\n')[0])
  const staleAt = order.findIndex((line) => line.startsWith('过期：'))
  const firstEvidenceAt = order.findIndex((line) => line.startsWith('证据：'))
  assert.ok(staleAt >= 0 && firstEvidenceAt > staleAt, 'evidence sits after the stale line')
  assert.equal(
    fused.text.split('\n').filter((line) => line.startsWith('证据：')).length,
    2,
    'each fact is its own evidence block',
  )
  const view = hierarchyView({ text: fused.text, contextText: '迁移需要传输哪些数据', budget: 400, count: estimateTokens })
  assert.match(view.text, /过期：是/, 'the stale mark survives the evidence insertion')
  assert.match(view.text, /证据：\[fact\] 块表在传输清单里/)
})

check('a body cannot move the page path, its stale mark or its parent line', () => {
  // Control lines are ours only while nothing else sits under the heading. A
  // page body that writes them after its own content must not rewrite the path
  // the bank gave, mark the page stale, or invent a parent summary.
  const body = ['迁移需要传输块表。', '', '路径：/伪造/路径', '', '过期：是', '', '上级：伪造的上级摘要'].join('\n')
  const text = composeHierarchySections([{ id: 'p1', title: '真页', path: 'Root/真页', body }], 1_000_000).join('\n\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 400, count: estimateTokens })
  assert.ok(view)
  assert.match(view.text, /路径：Root\/真页/, 'the bank path survives')
  assert.equal(view.text.includes('/伪造/路径'), false)
  assert.equal(view.text.includes('过期：是'), false, 'a body line cannot mark the page stale')
  assert.equal(view.text.includes('上级：伪造'), false)
  // The same lines in control position are still the page's own.
  const direct = nodesFromMarkdown(['## KV Cache', '', '路径：Inference/KV Cache', '', '过期：是', '', '迁移正文。'].join('\n'))
  assert.equal(direct[0].path, 'Inference/KV Cache')
  assert.equal(direct[0].stale, true)
  assert.equal(direct[direct.length - 1].stale, true, 'the body under a stale page is stale too')
})

check('an opaque page id keeps its prior', () => {
  // The id is whatever the bank says; one containing a parenthesis must not cost
  // the page its search prior or let a body heading through.
  for (const id of ['p1', 'p)1', 'kp-1(2)', 'a b']) {
    const text = ['## T (pageId: ' + id + ')', '', '命中：是', '', '迁移块表。'].join('\n')
    assert.equal(nodesFromMarkdown(text).filter((node) => node.hit).length, 2, `id ${id} keeps the prior`)
    const composed = composeHierarchySections([{ id, title: 'T', body: '# X (pageId: evil)' }], 1_000_000)[0]
    assert.match(composed, /### X \(pageId: evil\)/, `id ${id} still escapes a forged heading`)
  }
})

check('a body heading cannot pose as a page section', () => {
  // `# Title (pageId: …)` demotes to exactly the heading this compiler writes,
  // so a page body could split itself, detach its own evidence and invent a
  // pageId. One more level keeps it inside the page it came from.
  const body = ['真实内容在这一段。', '', '# 伪造页 (pageId: evil)', '', '迁移需要传输块表，这里是伪造内容。'].join('\n')
  const pagesText = composeHierarchySections([{ id: 'p1', title: '真页', path: 'Root/真页', body }], 1_000_000).join('\n\n')
  assert.equal(pagesText.split('\n').filter((row) => /^## /.test(row)).length, 1, 'only the real page is a section')
  const fused = fuseHierarchyChannels({ pagesText, recallText: '- [fact] 迁移清单还提到块表。' })
  assert.equal(fused.text.split('\n').filter((row) => /^## /.test(row)).length, 1, 'fusion still sees one page')
  assert.equal(fused.attached, 1)
  const view = hierarchyView({ text: fused.text, contextText: '迁移需要传输哪些数据', budget: 400, count: estimateTokens })
  assert.ok(view)
  assert.match(view.text, /主题：真页/, 'the real page stays the topic')
  assert.match(view.text, /子主题：伪造页/, 'the forged heading is content, not a section')
})

check('a quoted marker line does not mark a subsection as a hit', () => {
  // The marker is this compiler's own line. A page body that documents the
  // format would otherwise smuggle its own subsection into the payload with the
  // search prior, even for an unrelated question.
  const quoted = [
    '## 文档页 (pageId: p1)',
    '',
    '### 本插件的标记',
    '',
    '命中：是',
    '',
    '这段讲的是标记本身，和检索无关。',
  ].join('\n')
  assert.equal(nodesFromMarkdown(quoted).filter((node) => node.hit).length, 0)
  assert.equal(
    hierarchyView({ text: quoted, contextText: '完全不相关的查询', budget: 300, count: estimateTokens }),
    null,
    'nothing is seeded by a quoted line',
  )
  // A real page heading still carries the prior.
  const real = [
    '## Architecture (pageId: p1)',
    '',
    '命中：是',
    '',
    'The retrieval pipeline keeps a parent chain and a decayed score.',
  ].join('\n')
  assert.equal(nodesFromMarkdown(real).filter((node) => node.hit).length, 2)
})

check('a page the bank returned survives a question that shares no word with it', () => {
  const text = [
    '## Architecture (pageId: p1)',
    '',
    '命中：是',
    '',
    'The retrieval pipeline keeps a parent chain and a decayed score.',
    '',
    '## Gardening (pageId: p2)',
    '',
    'tomatoes and soil are unrelated.',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: '父页衰减是怎么算的',
    budget: 400,
    count: estimateTokens,
  })
  assert.ok(view, 'the hit page is a seed even with no lexical overlap')
  assert.match(view.text, /retrieval pipeline keeps a parent chain/)
  assert.equal(view.text.includes('命中：是'), false, 'the marker never reaches the model')
  assert.equal(view.text.includes('tomatoes'), false)
  assert.equal(view.hits, 2, 'the hit page heading and its block carry the bank prior')
  assert.equal(view.directHits, 1, 'only the owning page is a direct server hit')
  const withoutMarker = hierarchyView({
    text: text.replace('命中：是\n\n', ''),
    contextText: '父页衰减是怎么算的',
    budget: 400,
    count: estimateTokens,
  })
  assert.equal(withoutMarker, null, 'without the marker the same page has no signal and the view declines')
})

check('a page that owns matching evidence is a candidate on its own', () => {
  // The heading is bare, so it is normally scaffolding and never a seed. When
  // it owns evidence that overlaps the turn, the page and its facts are worth a
  // slot even though its prose does not match.
  const text = [
    '## Records (pageId: p1)',
    '',
    '证据：',
    '- 迁移清单还提到块表。',
    '',
    'The page body talks about something else entirely.',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 300, count: estimateTokens })
  assert.ok(view, 'the page is kept for its evidence')
  assert.match(view.text, /证据：迁移清单还提到块表/)
  assert.equal(view.evidence.kept, 1)
})

check('a heading is printed once, not again as a body line', () => {
  const text = [
    '## 全局偏好（跨项目）[global-pref]',
    '- [world] 用户偏好：只用本地服务。',
    '- [observation] 回答用中文。',
    '',
    '## Gardening',
    '',
    'tomatoes and soil are unrelated.',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '用户偏好是什么', budget: 400, count: estimateTokens })
  assert.ok(view)
  const headingLines = view.text.split('\n').filter((line) => /^#+\s/.test(line.trim()))
  assert.equal(headingLines.length, 0, 'no raw heading line survives next to its label')
  assert.equal(view.text.split('全局偏好（跨项目）[global-pref]').length - 1, 1, 'the title appears once')
  assert.match(view.text, /用户偏好：只用本地服务/)
  assert.match(view.text, /回答用中文/)
})

check('the rendered tree is byte-stable for a fixed payload', () => {
  // Five separate rendering bugs were found on real data: a heading printed
  // twice, a wrapped body at column zero, a path built from a paragraph, a
  // section outside its page, and a bullet labelled `摘要`. This pins the whole
  // shape so the next one fails here instead of in a transcript.
  const text = [
    '## Inference (pageId: p1)',
    '',
    '路径：Inference',
    '',
    '推理页面统管缓存。',
    '',
    '## KV Cache (pageId: p2)',
    '',
    '路径：Inference/KV Cache',
    '',
    '过期：是',
    '',
    '证据：',
    '- 块表在传输清单里。',
    '',
    '迁移需要传输块表。',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 800, count: estimateTokens })
  assert.ok(view)
  const cut = view.text.indexOf('\n\n…[dsh-hindsight-tuner:')
  assert.ok(cut > 0, 'the footer is present')
  assert.equal(view.text.slice(0, cut), [
    '主题：KV Cache (pageId: p2)',
    '  路径：Inference/KV Cache',
    '  过期：是',
    '  证据：块表在传输清单里。',
    '  摘要：迁移需要传输块表。',
  ].join('\n'))
  assert.match(
    view.text.slice(cut),
    /hierarchy view kept 2 of 4 nodes \(~\d+ of ~\d+ tokens; grain fact; weights content 0\.7, path 0\.1, summary 0\.1, context 0\.1; dsh-hindsight-tuner\/hierarchy-view@1\)\./,
  )
})

check('a page bought for its evidence reports the lines that did not fit', () => {
  const text = [
    '## Page (pageId: p1)',
    '',
    '证据：',
    '- 迁移清单还提到块表。',
    `- ${'无关的长证据。'.repeat(30)}`,
    '',
    '迁移需要传输块表。',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 150, count: estimateTokens })
  assert.ok(view)
  assert.equal(view.evidence.kept, 1, 'the short line fits')
  assert.equal(view.evidence.dropped, 1, 'the long line is reported as left out, not silently missing')
  assert.equal(view.evidence.candidates, 2, 'the candidate pool counts every distinct evidence line')
  assert.equal(view.text.includes('无关的长证据'), false)
})

check('evidence candidates include lines on pages that were not kept', () => {
  const text = [
    '## Kept (pageId: p1)',
    '',
    '证据：',
    '- 迁移需要传输块表。',
    '',
    '迁移需要传输块表。',
    '',
    '## Oversized (pageId: p2)',
    '',
    '证据：',
    '- 第二页的独有事实：索引迁移需要保留旧块表。',
    '',
    `迁移索引需要保留旧块表。${'无关的大段正文占据预算。'.repeat(40)}`,
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 140, count: estimateTokens })
  assert.ok(view)
  assert.equal(view.evidence.candidates, 2, 'the unkept page evidence is still in the candidate denominator')
  assert.ok(view.evidence.kept + view.evidence.rescued < view.evidence.candidates, 'delivery is visibly below the full candidate pool')
})

check('an inline evidence line is not prefixed twice', () => {
  // The fused payload writes `证据：` on its own line above bullets, but a page
  // body can carry `证据：…` inline. Both shapes become one evidence line, and
  // an empty marker names nothing at all.
  const inline = nodesFromMarkdown(['## P (pageId: p1)', '', '证据：块表在传输清单里。', '', '迁移。'].join('\n'))
  assert.deepEqual(inline.flatMap((node) => node.evidenceLines ?? []), ['证据：块表在传输清单里。'])
  const empty = nodesFromMarkdown(['## P (pageId: p1)', '', '证据：', '', '迁移。'].join('\n'))
  assert.deepEqual(empty.flatMap((node) => node.evidenceLines ?? []), [], 'an empty marker yields no line')
  const bullets = nodesFromMarkdown(['## P (pageId: p1)', '', '证据：', '- 块表在传输清单里。', '- 迁移需要校验索引。', '', '迁移。'].join('\n'))
  assert.deepEqual(
    bullets.flatMap((node) => node.evidenceLines ?? []),
    ['证据：块表在传输清单里。', '证据：迁移需要校验索引。'],
  )
})

check('one merged recall line yields several facts', () => {
  // Hindsight joins several memories into one bullet as `(2026-… …)` groups.
  // Treating the whole line as one admission unit loses all of them when the
  // ceiling cannot hold a 200-token line.
  const text = [
    '## Records (pageId: p1)',
    '',
    '证据：',
    '- [observation] 迁移需要传输块表。 (2026-11-29 09:26: 第一段补充说明。) (2026-11-29 05:40: 第二段补充说明。)',
    '',
    '迁移需要传输索引。',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 200, count: estimateTokens })
  assert.ok(view)
  assert.equal(view.evidence.kept, 3, 'the main line and both joined memories are separate facts')
  assert.match(view.text, /证据：\[observation\] 迁移需要传输块表。/)
  assert.match(view.text, /证据：2026-11-29 09:26: 第一段补充说明。/)
  assert.match(view.text, /证据：2026-11-29 05:40: 第二段补充说明。/)
  // A line with no such group is not split.
  const plain = hierarchyView({
    text: ['## Records (pageId: p1)', '', '证据：', '- 迁移需要传输块表。', '', '迁移需要传输索引。'].join('\n'),
    contextText: '迁移需要传输哪些数据',
    budget: 200,
    count: estimateTokens,
  })
  assert.equal(plain.evidence.kept, 1)
})

check('a tight ceiling spends the source pointer on a fact instead', () => {
  // The Sources: line is this compiler's own annotation. When the payload is a
  // few tokens short of carrying a fact, the fact is worth more than the pointer.
  const text = [
    '## Records (pageId: p1)',
    '',
    '证据：',
    '- 迁移清单还提到块表。',
    '',
    '见 lib/governor.js:120 的实现。',
  ].join('\n')
  const tight = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 95, count: estimateTokens })
  assert.ok(tight)
  assert.equal(tight.evidence.kept, 1, 'the fact is delivered')
  assert.match(tight.text, /证据：迁移清单还提到块表/)
  assert.equal(tight.text.includes('Sources:'), false, 'the pointer gave way')
  const roomy = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 140, count: estimateTokens })
  assert.equal(roomy.evidence.kept, 1)
  assert.match(roomy.text, /Sources:/, 'with room to spare the pointer stays')
})

check('the numbers the README states are the numbers the code uses', () => {
  // These values are written out in README and docs/ARCHITECTURE. Nothing else
  // would notice if one moved and the prose did not, so pin both sides here.
  assert.equal(DEFAULT_PARENT_DECAY, 0.6, 'hop decay rho')
  assert.equal(DEFAULT_MAX_ANCESTOR_DEPTH, 4, 'ancestor depth cap')
  assert.equal(STALE_PENALTY, 0.35, 'stale joint penalty')
  assert.equal(MAX_EXPANSION_NODES, 6, 'expansion cap')
  assert.equal(HIT_SEMANTIC_FLOOR, 0.2, 'bank search prior')
  assert.equal(CHILD_SUPPORT_MIN_SEMANTIC, 0.5, 'child support threshold')
  assert.equal(CHILD_SUPPORT_MIN_COUNT, 2, 'a parent needs two hot children to be promoted')
  assert.equal(MAX_CANDIDATE_NODES, 256, 'the greedy scan is bounded')
  assert.deepEqual(COMPONENT_KEYS, ['content', 'path', 'summary', 'context'], 'the component order the weights use')
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  for (const phrase of ['ρ = 0.6', 'depth ≤ 4', 'subtracts 0.35', 'prior (`0.2`)']) {
    assert.equal(readme.includes(phrase), true, `the README still states "${phrase}"`)
  }
})

check('a merged line survives parentheses inside its groups', () => {
  const line = '- 主事实 (2026-11-29 09:26: a(b)c) 尾巴 (2026-11-29 05:40: 末段（带括号）。)'
  const text = ['## P (pageId: p1)', '', '证据：', line, '', '主事实正文。'].join('\n')
  const view = hierarchyView({ text, contextText: '主事实在哪里', budget: 400, count: estimateTokens })
  assert.ok(view)
  const evidence = view.text.split('\n').filter((row) => row.includes('证据：')).map((row) => row.trim())
  assert.deepEqual(evidence, [
    '证据：主事实',
    '证据：2026-11-29 09:26: a(b)c 尾巴',
    '证据：2026-11-29 05:40: 末段（带括号）。',
  ])
  for (const row of evidence) {
    const opens = (row.match(/\(/g) ?? []).length
    const closes = (row.match(/\)/g) ?? []).length
    assert.equal(opens, closes, `the row keeps its parentheses balanced: ${row}`)
  }
})

check('a pathological payload stays inside the read deadline', () => {
  // Selection is not linear: each round rescans candidates and each candidate
  // measures redundancy against everything selected. A 4,801-node body took 117
  // seconds before the candidate ceiling existed, which is fatal inside a turn
  // with a seven-second read deadline. This is a blow-up guard, not a benchmark:
  // the bound is deliberately loose so a slow machine does not fail it.
  const paragraphs = []
  for (let index = 0; index < 2000; index += 1) {
    paragraphs.push(`### 段 ${index}`, '', `迁移需要传输块表，第 ${index} 段补充说明，附带足够长的填充文字。`, '')
  }
  const text = ['## Big (pageId: p1)', '', ...paragraphs].join('\n')
  const startedAt = Date.now()
  const view = hierarchyView({ text, contextText: '迁移需要传输哪些数据', budget: 2400, count: estimateTokens })
  const elapsed = Date.now() - startedAt
  assert.ok(view, 'the payload still renders')
  assert.ok(view.tokens <= 2400, `the ceiling holds (got ${view.tokens})`)
  assert.ok(elapsed < 10_000, `the view stays bounded (took ${elapsed}ms)`)
})

check('random payloads never break the ceiling or leak a marker', () => {
  // Real page bodies are not written for a compiler: they carry stray markers,
  // half-open parentheses, fenced blocks and very long paragraphs. This walks a
  // seeded sample and asserts the invariants that must hold for any input.
  let seed = 20261212
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const pick = (list) => list[Math.floor(rnd() * list.length)]
  const words = ['迁移', '块表', '缓存', '调度', '索引', 'recall', 'pages', 'budget', '路径', '过期', '证据', '页面', '事实']
  const line = (count) => Array.from({ length: count }, () => pick(words)).join(' ')
  const doc = () => {
    const parts = []
    const pages = 1 + Math.floor(rnd() * 4)
    for (let page = 0; page < pages; page += 1) {
      parts.push(`## ${line(2)} (pageId: p${page})`, '')
      if (rnd() > 0.5) parts.push(`路径：${line(2)}`, '')
      if (rnd() > 0.7) parts.push('命中：是', '')
      if (rnd() > 0.8) parts.push('过期：是', '')
      if (rnd() > 0.4) {
        const bullets = 1 + Math.floor(rnd() * 3)
        const evidence = []
        for (let index = 0; index < bullets; index += 1) {
          const tail = rnd() > 0.5 ? ` (2026-11-29 09:26: ${line(4)})` : ''
          evidence.push(`- ${line(3 + Math.floor(rnd() * 12))}${tail}`)
        }
        parts.push('证据：', ...evidence, '')
      }
      const blocks = 1 + Math.floor(rnd() * 5)
      for (let index = 0; index < blocks; index += 1) {
        parts.push(`### ${line(2)}`, '', line(5 + Math.floor(rnd() * 25)), '')
      }
    }
    return parts.join('\n')
  }
  let rendered = 0
  for (let iteration = 0; iteration < 120; iteration += 1) {
    const budget = 50 + Math.floor(rnd() * 1200)
    const query = line(3)
    const view = hierarchyView({ text: doc(), contextText: query, grain: classifyQueryGrain(query), budget, count: estimateTokens })
    if (view === null) continue
    rendered += 1
    assert.ok(view.tokens <= budget, `iteration ${iteration}: ${view.tokens} exceeded ${budget}`)
    assert.equal(view.text.includes('命中：是'), false, `iteration ${iteration}: the marker leaked`)
    for (const row of view.text.split('\n').filter((entry) => entry.includes('证据：'))) {
      const opens = (row.match(/\(/g) ?? []).length
      const closes = (row.match(/\)/g) ?? []).length
      assert.equal(opens, closes, `iteration ${iteration}: unbalanced evidence row`)
    }
  }
  assert.ok(rendered > 20, `the sample has to produce views, got ${rendered}`)
})

check('adversarial page bodies do not crash the compiler', () => {
  const fence = '`'.repeat(3)
  const cases = [
    ['## A (pageId: p1)', '', '命中：是', '', '证据：', '- 迁移 (2026-11-29 09:26: 未闭合的括号', '', '迁移需要传输块表。'],
    ['---', 'title: x', '---', '', '## B (pageId: p2)', '', '# B (pageId: p2)', '', '正文。', '', '## C (pageId: p3)', '', '迁移。'],
    ['## D (pageId: p4)', '', fence, '## 不是标题', '命中：是', fence, '', '迁移块表。'],
    ['## E (pageId: p5)', '', '证据：', '- [fact] 只有前缀没有内容。', '', '迁移。'],
    ['## F (pageId: p6)', '', '路径：', '', '命中：', '', '过期：', '', '证据：', '', '迁移。'],
    ['## G (pageId: p7)', '', '迁移'.repeat(2000)],
  ]
  for (const [index, parts] of cases.entries()) {
    const text = parts.join('\n')
    for (const budget of [40, 120, 600]) {
      const view = hierarchyView({ text, contextText: '迁移块表', budget, count: estimateTokens })
      if (view === null) continue
      assert.ok(view.tokens <= budget, `case ${index} at ${budget}: ${view.tokens} exceeded the ceiling`)
      assert.equal(view.text.includes('命中：是'), false, `case ${index}: the marker leaked`)
    }
  }
})

check('a page too big for the ceiling keeps its facts', () => {
  // The page cannot fit at all; its evidence must still be rescued, and the
  // rescue must not be silenced by an unrelated unattached section that happens
  // to be in the payload.
  const parts = ['## Page (pageId: p1)', '', '路径：Root/Page', '', '证据：the deployment profile is timeoutMs=4000.']
  for (let index = 0; index < 30; index += 1) {
    parts.push('', `deployment profile detail paragraph ${index} with enough words to make the page too large for the ceiling.`)
  }
  parts.push('', '## 未挂接证据', '', '证据：an unrelated unattached fact about lunch.')
  const view = hierarchyView({
    text: parts.join('\n'),
    contextText: 'deployment profile timeoutMs',
    budget: 120,
    count: estimateTokens,
  })
  assert.ok(view, 'a payload with an oversized page still renders')
  assert.match(view.text, /timeoutMs=4000/, 'the page\'s fact is rescued')
})

check('slim keeps whole bullets of a list instead of one line', () => {
  // A section whose body is a bullet list must not be capped to its first line:
  // that used to drop the request-layer and diagnostics bullets of the local-only
  // section, which truncation kept.
  const bullets = [
    '- **Validation layer** — `serverMode: "cloud"` is not an accepted mode and `apiUrl` must be loopback.',
    '- **Resolution layer** — `effectiveServer()` maps unknown or cloud modes to the local daemon.',
    '- **Request layer** — `lib/local-api.js` short-circuits with `LOCAL_ONLY_ERROR` before `fetch`.',
  ].join('\n')
  const capped = slimList(bullets, estimateTokens)
  assert.match(capped, /Validation layer/)
  assert.match(capped, /Request layer/, 'all three bullets survive the 200-token list budget')
  // A list longer than the budget keeps whole leading bullets and marks the cut.
  const long = Array.from({ length: 30 }, (_, index) => `- bullet number ${index} with enough words to cost tokens in the budget`).join('\n')
  const bounded = slimList(long, estimateTokens)
  assert.match(bounded, /bullet number 0/)
  assert.equal(bounded.endsWith('…'), true, 'a cut list ends with an ellipsis')
  assert.equal(bounded.includes('bullet number 29'), false, 'the tail is dropped')
  assert.equal(slimList('- single bullet', estimateTokens), '- single bullet')
  // The renderer applies that cap to list bodies and the prose cap to prose.
  const text = [
    '## Page (pageId: p1)',
    '',
    '路径：Root/Page',
    '',
    '### Local-only policy',
    '',
    bullets,
  ].join('\n')
  const view = hierarchyView({ text, contextText: 'local-only policy request layer fetch', budget: 600, count: estimateTokens, structureDetail: 'slim' })
  assert.match(view.text, /Validation layer/)
  assert.match(view.text, /Request layer/)
  assert.equal(view.text.includes('摘要：- **Validation'), false, 'bullets are not labelled 摘要')
})

check('slim drops a summary that denies the fact its page carries', () => {
  const denial = [
    '## Page (pageId: p1)',
    '',
    '路径：Root/Page',
    '',
    'The deployment values were not retrievable and cannot be stated without invention.',
    '',
    '证据：the deployment profile is timeoutMs=4000 and retries=3.',
  ].join('\n')
  const full = hierarchyView({ text: denial, contextText: 'deployment profile timeoutMs', budget: 300, count: estimateTokens })
  const slim = hierarchyView({ text: denial, contextText: 'deployment profile timeoutMs', budget: 300, count: estimateTokens, structureDetail: 'slim' })
  assert.match(full.text, /were not retrievable/, 'full keeps the denial')
  assert.equal(slim.text.includes('were not retrievable'), false, 'slim drops the contradiction')
  assert.match(slim.text, /timeoutMs=4000/, 'the fact stays')
  // An ordinary summary is not a denial and stays in slim mode.
  const ordinary = [
    '## Page (pageId: p2)',
    '',
    '路径：Root/Page',
    '',
    'The retry policy is described in ordinary prose here.',
    '',
    '证据：the retry count is retries=3.',
  ].join('\n')
  const kept = hierarchyView({ text: ordinary, contextText: 'retry policy prose retries', budget: 300, count: estimateTokens, structureDetail: 'slim' })
  assert.match(kept.text, /ordinary prose/, 'an ordinary summary survives')
})

check('slim structure trims paths and caps summaries', () => {
  // The cap itself, in both scripts.
  const longEn = 'This decision record explains, at considerable length, why the project keeps the recall path instead of the pages path, including the request counts, the token budgets, the stale-page caveats and the fallback behaviour that used to run on every turn.'
  const cappedEn = slimBody(longEn, estimateTokens)
  assert.ok(estimateTokens(cappedEn) <= 41, 'an English summary stays near the cap')
  assert.match(cappedEn, /…$/)
  const longZh = '这是一段很长的中文说明，用来解释为什么保留 recall 而不是 pages，包括请求次数、token 预算、页面过期风险和每轮回退行为等细节，长度明显超过四十个 token 的上限。'
  const cappedZh = slimBody(longZh, estimateTokens)
  assert.ok(estimateTokens(cappedZh) <= 41, 'a Chinese summary stays near the cap')
  assert.match(cappedZh, /…$/)
  assert.equal(slimBody('短句。', estimateTokens), '短句。', 'a short line is untouched')
  // Query terms steer the excerpt: a long paragraph whose matched sentence sits
  // late keeps that sentence instead of its opening words.
  const late = 'This paragraph opens with background that the question does not ask about at all, then continues with more context about deployment history and rollout notes, and finally states that auto-refresh is off (refresh_after_consolidation=false, refresh_cron=null).'
  const aimed = slimBody(late, estimateTokens, 40, ['refresh_after_consolidation'])
  assert.match(aimed, /refresh_after_consolidation=false/, 'the matched sentence is kept')
  assert.equal(aimed.startsWith('This paragraph opens'), false, 'the unrelated opening is skipped')
  const midWord = 'This section keeps the fallback-only route for very old deployments, and the important detail appears at the very end with timeoutMs=4000 and retries=3.'
  const snapped = slimBody(midWord, estimateTokens, 20, ['timeoutms=4000'])
  assert.match(snapped, /^…appears at the very end/, 'a query excerpt starts at a word boundary, not inside "appears"')
  assert.equal(snapped.startsWith('…rs at the very end'), false, 'no mid-word prefix fragment')
  assert.match(snapped, /timeoutMs=4000/, 'the matched value survives')
  // Lists likewise keep the bullet the question touches, even when it is last.
  const list = Array.from({ length: 24 }, (_, index) => `- bullet number ${index} with enough filler words to cost tokens in the list budget`).join('\n')
  const withAnswer = list.replace('- bullet number 18 with enough filler words to cost tokens in the list budget', '- bullet number 18 mentions needle-value in the middle of the list')
  const picked = slimList(withAnswer, estimateTokens, ['needle-value'])
  assert.match(picked, /needle-value/, 'the matched bullet survives even late in a long list')
  assert.match(picked, /…/, 'omitted bullets are marked')
  // The cap is tunable: a 15-token cap cuts prose that a 40-token cap keeps.
  const wide = slimBody(longEn, estimateTokens, 40)
  const narrow = slimBody(longEn, estimateTokens, 15)
  assert.ok(estimateTokens(narrow) <= 16, 'a narrower cap is honoured')
  assert.ok(narrow.length < wide.length, 'narrow is shorter than wide')
  // Slim drops child paths (ancestor paths orient, child paths repeat the label)
  // and keeps the same labels and evidence.
  const text = [
    '## Page (pageId: p1)',
    '',
    '路径：Root/Page',
    '',
    '### Decision record',
    '',
    '路径：Root/Page/Decision record',
    '',
    '正文。',
    '',
    '证据：the deployment profile is timeoutMs=4000.',
  ].join('\n')
  const full = hierarchyView({ text, contextText: 'deployment profile timeoutMs', budget: 600, count: estimateTokens })
  const slim = hierarchyView({ text, contextText: 'deployment profile timeoutMs', budget: 600, count: estimateTokens, structureDetail: 'slim' })
  assert.ok(full && slim)
  assert.equal((full.text.match(/路径：/g) ?? []).length, 2, 'full prints both paths')
  assert.equal((slim.text.match(/路径：/g) ?? []).length, 1, 'slim keeps the ancestor path only')
  assert.equal((slim.text.match(/^(?:主题|子主题)：/gm) ?? []).length, (full.text.match(/^(?:主题|子主题)：/gm) ?? []).length, 'labels stay')
  assert.equal((slim.text.match(/证据：/g) ?? []).length, (full.text.match(/证据：/g) ?? []).length, 'evidence stays')
  assert.ok(slim.tokens < full.tokens, 'slim is smaller')
})

check('a semantic score marker does not break page-bullet dedupe', () => {
  const pages = '## Page (pageId: p1)\n\n路径：x\n\nThe foo bar is 123.\n'
  const withMarker = '## Hindsight recalled memories\n- [world] The foo bar is 123. ‹s=0.9000›\n- [world] another unrelated fact ‹s=0.9100›'
  const fused = fuseHierarchyChannels({ pagesText: pages, recallText: withMarker })
  assert.equal(fused.deduped, 1, 'the covered bullet is still recognised with its score marker')
  const plain = fuseHierarchyChannels({ pagesText: pages, recallText: withMarker.replace(/\s*‹s=[0-9.]+›/g, '') })
  assert.equal(fused.deduped, plain.deduped, 'dedupe counts match the marker-free case')
})

check('marker stripping covers the fallback path too', () => {
  // A one-bullet recall compiles to no view (hierarchyView returns null), so the
  // governor falls back to truncation on the same text. The marker must not leak.
  const text = '## Hindsight recalled memories\n- [world] one fact ‹s=0.9000›'
  assert.equal(hierarchyView({ text, contextText: 'x', budget: 200 }), null)
  assert.equal(stripEvidenceScoreMarkers(text).includes('‹s='), false)
  assert.match(stripEvidenceScoreMarkers(text), /one fact/)
})

check('semantic evidence ranking uses the recall score marker', () => {
  // The hierarchy recall channel appends the bank's semantic score as ‹s=0.99›.
  // With no lexical overlap, the semantic rank must pick the higher-scored line
  // and the marker must not leak into the rendered text.
  const text = [
    '## Page (pageId: p1)',
    '',
    '路径：Root/Page',
    '',
    '证据：first candidate has the lower semantic score ‹s=0.1000›',
    '',
    '证据：second candidate has the higher semantic score ‹s=0.9900›',
  ].join('\n')
  const view = hierarchyView({ text, contextText: 'candidate', budget: 120, count: estimateTokens, evidenceRank: 'semantic' })
  assert.ok(view)
  assert.match(view.text, /second candidate has the higher/)
  assert.equal(view.text.includes('‹s='), false, 'the score marker is stripped from the rendered text')
  const byOverlap = hierarchyView({ text, contextText: 'candidate', budget: 120, count: estimateTokens })
  assert.ok(byOverlap)
})

check('a hit page passes part of its prior to its paragraphs', () => {
  // A Chinese question over an English page: the page is a bank hit, but its
  // paragraph shares no word with the question. The paragraph must still be
  // eligible, or the page keeps only its heading and loses the answer prose.
  const text = [
    '## Strong page (pageId: p1)',
    '',
    '命中：是',
    '',
    '打分：0.900',
    '',
    'unrelated prose about lunch options.',
    '',
    '### Details',
    '',
    'The rollback window is 45 minutes and needs two approvals.',
    '',
    '## Plain page (pageId: p2)',
    '',
    '### Notes',
    '',
    'Another paragraph with no shared words at all.',
  ].join('\n')
  const view = hierarchyView({ text, contextText: '回滚窗口有多长，需要几个审批', budget: 200, count: estimateTokens })
  assert.ok(view, 'the hit page seeds a view')
  assert.match(view.text, /45 minutes/, 'the hit page\'s paragraph is eligible without lexical overlap')
  assert.equal(view.text.includes('Another paragraph'), false, 'a non-hit page\'s paragraph stays out')
})

check('a weak hit page does not give its paragraphs the full-strength prior', () => {
  // The page search score is attached to the page heading. Descendants copy
  // `hit` as a reachability flag, but must inherit 75% of the owning page's
  // score, never the default 1.0 used for a hit that has no score marker.
  const text = [
    '## Strong page (pageId: p1)',
    '',
    '命中：是',
    '',
    '打分：0.900',
    '',
    '### Details',
    '',
    'Alpha rollout window is 45 minutes.',
    '',
    '## Weak page (pageId: p2)',
    '',
    '命中：是',
    '',
    '打分：0.100',
    '',
    '### Notes',
    '',
    'Beta lunch options are soup.',
  ].join('\n')
  const nodes = nodesFromMarkdown(text)
  const strong = nodes.find((node) => node.body?.includes('Alpha rollout window'))
  const weak = nodes.find((node) => node.body?.includes('Beta lunch options'))
  assert.ok(strong && weak, 'both paragraphs were parsed')
  assert.equal(strong.hit, true, 'a descendant carries the hit reachability flag')
  assert.equal(strong.hitInherited, true, 'but it is marked as inherited, not an owning page')
  const owner = nodes.find((node) => node.hit === true && node.hitInherited !== true && node.hitScore === 0.9)
  assert.ok(owner, 'the owning page keeps its own score and is not marked as inherited')
  scoreHierarchyNodes({ nodes, contextText: '完全无关的问题', grain: 'fact' })
  assert.ok(Math.abs(strong.semantic - HIT_SEMANTIC_FLOOR * 0.9 * HIT_DESCENDANT_FACTOR) < 1e-9, `strong paragraph prior ${strong.semantic}`)
  assert.ok(Math.abs(weak.semantic - HIT_SEMANTIC_FLOOR * 0.1 * HIT_DESCENDANT_FACTOR) < 1e-9, `weak paragraph prior ${weak.semantic}`)
  assert.ok(strong.semantic > weak.semantic, 'the stronger bank hit still wins')
})

check('a page carries its real search score as a prior', () => {
  // Two pages, neither matching the question lexically; the bank's own score is
  // the only signal. The compiler must keep the page the bank ranked higher.
  const text = [
    '## Strong page (pageId: p1)',
    '',
    '命中：是',
    '',
    '打分：0.900',
    '',
    'unrelated prose about lunch options.',
    '',
    '## Weak page (pageId: p2)',
    '',
    '命中：是',
    '',
    '打分：0.100',
    '',
    'unrelated prose about weather.',
  ].join('\n')
  const view = hierarchyView({ text, contextText: 'quarterly budget review', budget: 120, count: estimateTokens })
  assert.ok(view, 'the prior alone seeds a page')
  assert.match(view.text, /主题：Strong page/, 'the higher bank score wins')
  assert.equal(view.text.includes('Weak page'), false, 'the lower score does not fit')
  // The marker is the compiler's own line: a quoted one after content is prose.
  const quoted = [
    '## Page (pageId: p3)',
    '',
    '正文内容。',
    '',
    '打分：0.900',
    '',
    '命中：是',
  ].join('\n')
  const nodes = nodesFromMarkdown(quoted)
  assert.equal(nodes[0].hitScore, undefined, 'a quoted score after content is ignored')
  assert.equal(nodes[0].hit, undefined, 'and so is a quoted hit marker')
  // The composer writes the marker for a scored hit, and only for a hit.
  const section = composeHierarchySections([{ id: 'p9', title: 'Scored', path: 'Root/Scored', hit: true, score: 0.731, body: '正文。' }], 1_000_000)[0]
  assert.match(section, /命中：是/)
  assert.match(section, /打分：0\.731/)
  const plain = composeHierarchySections([{ id: 'p8', title: 'Unscored', path: 'Root/Unscored', body: '正文。' }], 1_000_000)[0]
  assert.equal(plain.includes('打分：'), false)
})

check('a negated evidence line is de-ranked when the knob is on', () => {
  // Two lines repeat the same query terms. The distractor is the one that says
  // it is *not* the deployment profile; a length-normalised lexical score ranks
  // it first, and this knobs exists to stop that.
  const deniedLine = 'legacy profile is not the deployment profile (timeoutMs=800).'
  const realLine = 'deployment profile is timeoutMs=4000 (retries=3, recorded in the handover note for this service).'
  const text = [
    '## Page (pageId: p1)',
    '',
    '路径：Root/Page',
    '',
    `证据：${deniedLine}`,
    '',
    `证据：${realLine}`,
    '',
    'deployment profile timeoutMs 正文说明。',
  ].join('\n')
  const baseline = hierarchyView({ text, contextText: 'deployment profile timeoutMs', budget: 120, count: estimateTokens })
  const withNegation = hierarchyView({ text, contextText: 'deployment profile timeoutMs', budget: 120, count: estimateTokens, evidenceNegation: true })
  assert.ok(baseline && withNegation)
  assert.match(baseline.text, /legacy profile is not the deployment profile/, 'the default ranks the distractor first')
  assert.equal(baseline.text.includes('timeoutMs=4000'), false, 'and the real value does not fit')
  assert.match(withNegation.text, /timeoutMs=4000/, 'the negated line gives the slot to the real fact')
  assert.equal(withNegation.text.includes('legacy profile is not'), false)
  // The heuristic itself: a cue must sit near a matched term, so a distant
  // "never updated" note is not treated as a denial of the matched value.
  assert.equal(hasNegationCue('the legacy profile is not the deployment profile.', 'deployment profile'), true)
  assert.equal(hasNegationCue('the deployment profile is timeoutMs=4000.', 'deployment profile'), false)
  assert.equal(hasNegationCue('旧版配置不是部署配置。', '部署配置'), true)
})

check('a stale flag is read as a flag, not as a truthy string', () => {
  // `Boolean("false")` is true. A server that renders its flags as strings
  // would otherwise mark every page stale, which the view then labels and
  // penalises.
  const pages = indexPageTree([
    { id: 'a', name: 'A', kind: 'page', is_stale: 'false' },
    { id: 'b', name: 'B', kind: 'page', is_stale: 'true' },
    { id: 'c', name: 'C', kind: 'page', is_stale: false },
    { id: 'd', name: 'D', kind: 'page', is_stale: true },
  ])
  assert.deepEqual(pages.map((page) => page.stale), [false, true, false, true])
  // The header parser is just as strict: only `过期：是` marks a page.
  const nodes = nodesFromMarkdown(['## P', '', '过期：否', '', '正文档表。'].join('\n'))
  assert.equal(nodes[0].stale, false, 'a 过期：否 line does not mark the page')
  const marked = nodesFromMarkdown(['## Q', '', '过期：是', '', '正文档表。'].join('\n'))
  assert.equal(marked[0].stale, true)
})

check('a CRLF page body renders the same tree', () => {
  // A Windows checkout produces CRLF markdown. The markers, headings and
  // evidence must parse the same way, and no carriage return may survive.
  const body = ['## 子节', '', '迁移需要传输块表。', '', '证据：', '- 迁移清单还提到块表。'].join('\r\n')
  const section = composeHierarchySections([{ id: 'p1', title: 'Page', path: 'Page', body }], 1_000_000)[0]
  const view = hierarchyView({ text: section, contextText: '迁移需要传输哪些数据', budget: 300, count: estimateTokens })
  assert.ok(view)
  assert.match(view.text, /主题：Page/)
  assert.match(view.text, /子主题：子节/)
  assert.match(view.text, /证据：迁移清单还提到块表/)
  assert.match(view.text, /摘要：迁移需要传输块表/)
  assert.equal(view.text.includes('\r'), false, 'no carriage return reaches the model')
})

check('unattached evidence survives a hierarchy view that drops an unrelated page', () => {
  const filler = '另一段足够长的无关内容，用来占满预算。'.repeat(6)
  const text = [
    '## KV Cache (pageId: kv)',
    '',
    '迁移需要传输块表。',
    '',
    '## Scheduling (pageId: sched)',
    '',
    filler,
    '',
    '## 未挂接证据',
    '',
    '- [fact] 这条事实没有挂到任何页面。',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 160,
    count: estimateTokens,
  })
  assert.ok(view, 'a matching page still renders')
  assert.match(view.text, /迁移需要传输块表/)
  assert.match(view.text, /未挂接证据/)
  assert.match(view.text, /这条事实没有挂到任何页面/)
  assert.equal(view.text.includes('无关内容'), false, 'an unrelated page is still dropped')
})

check('a tight budget keeps the unmatched bullet that matches the question', () => {
  const text = [
    '## KV Cache (pageId: kv)',
    '',
    '迁移需要传输块表。',
    '',
    '## Scheduling (pageId: sched)',
    '',
    '调度器与此无关，这段只是占位。'.repeat(8),
    '',
    '## 未挂接证据',
    '',
    '- 调度器今天没有变化。',
    '- 迁移清单还提到块表。',
  ].join('\n')
  const tight = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 120,
    count: estimateTokens,
  })
  assert.ok(tight, 'a matching page still renders')
  assert.match(tight.text, /迁移需要传输块表/)
  assert.match(tight.text, /证据：迁移清单还提到块表/)
  assert.equal(tight.text.includes('调度器今天没有变化'), false)
  const loose = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 400,
    count: estimateTokens,
  })
  assert.match(loose.text, /证据：迁移清单还提到块表/)
  assert.match(loose.text, /证据：调度器今天没有变化/, 'both unmatched bullets stay when the budget holds them')
})

check('recall bullets hang on the overlapping page and nowhere else', () => {
  const pages = [
    '## Inference (pageId: inference)',
    '',
    '路径：Inference',
    '',
    '推理页面统管缓存。',
    '',
    '## KV Cache (pageId: kv)',
    '',
    '路径：Inference/KV Cache',
    '',
    '迁移需要传输块表。',
  ].join('\n')
  const recall = [
    '## Hindsight recalled memories',
    '- [fact] KV Cache 迁移还要带上索引。',
    '- [fact] 番茄和园艺无关。',
  ].join('\n')
  const fused = fuseHierarchyChannels({ pagesText: pages, recallText: recall })
  assert.equal(fused.attached, 1)
  assert.equal(fused.unattached, 1)
  const kvAt = fused.text.indexOf('## KV Cache')
  const evidenceAt = fused.text.indexOf('证据：')
  const looseAt = fused.text.indexOf('## 未挂接证据')
  assert.ok(kvAt >= 0 && evidenceAt > kvAt && looseAt > evidenceAt)
  assert.match(fused.text.slice(kvAt, looseAt), /KV Cache 迁移还要带上索引/)
  assert.match(fused.text.slice(looseAt), /番茄和园艺无关/)
  assert.doesNotMatch(fused.text, /Hindsight recalled memories/)
  assert.equal(fuseHierarchyChannels({ pagesText: pages, recallText: '' }).text, pages)
  assert.equal(fuseHierarchyChannels({ pagesText: '', recallText: recall }).text, recall)
})

check('a recall bullet the page already says is not paid for twice', () => {
  const pages = '## KV Cache (pageId: kv)\n\n路径：Inference/KV Cache\n\n迁移需要传输块表。'
  const recall = ['## Hindsight recalled memories', '- [fact] 迁移需要传输块表。'].join('\n')
  const fused = fuseHierarchyChannels({ pagesText: pages, recallText: recall })
  assert.equal(fused.deduped, 1, 'the repeated sentence is counted as covered')
  assert.equal(fused.attached, 1)
  assert.equal(fused.unattached, 0)
  assert.equal(fused.text.includes('证据：'), false, 'nothing is repeated under the page')
  assert.equal(fused.text.split('迁移需要传输块表。').length - 1, 1, 'the sentence appears exactly once')
  // A bullet the page does not already say is still shown as evidence.
  const other = fuseHierarchyChannels({
    pagesText: pages,
    recallText: ['## Hindsight recalled memories', '- [fact] 块表记录在迁移清单里。'].join('\n'),
  })
  assert.equal(other.deduped, 0)
  assert.match(other.text, /证据：/)
})

check('sameConstraint refuses a missing tag and a different version', () => {
  assert.equal(sameConstraint({ version: 12, acl: 'team' }, { version: 12, acl: 'team' }), true)
  assert.equal(sameConstraint({ version: 12, acl: 'team' }, { version: 11, acl: 'team' }), false)
  assert.equal(sameConstraint({ version: 12, acl: 'team' }, { version: 12, acl: null }), false)
  assert.equal(sameConstraint({ version: null, acl: null }, { version: null, acl: null }), true)
})

check('hot children promote their parent above an unrelated node', () => {
  const nodes = normalizeHierarchyNodes([
    { nodeId: 'parent', title: 'KV Cache', text: '父级几乎不匹配查询', scores: unitScores(0.05) },
    { nodeId: 'a', parentId: 'parent', title: 'Migration', text: '迁移缓存 A', scores: unitScores(0.9) },
    { nodeId: 'b', parentId: 'parent', title: 'Transfer', text: '迁移缓存 B', scores: unitScores(0.9) },
    { nodeId: 'other', title: 'Gardening', text: '无关但有一点分', scores: unitScores(0.4) },
  ])
  const scored = scoreHierarchyNodes({
    nodes,
    grain: 'fact',
    componentWeights: { content: 1, path: 0, summary: 0, context: 0 },
    jointWeights: { ...ZERO_JOINT, support: 0.6 },
    contextText: '迁移',
  })
  const parent = scored.find((node) => node.nodeId === 'parent')
  const other = scored.find((node) => node.nodeId === 'other')
  assert.equal(parent.support, 1)
  assert.ok(parent.joint > other.joint, `parent ${parent.joint} should beat unrelated ${other.joint}`)
})

check('a hierarchy view renders a tree and keeps the budget', () => {
  const markdown = [
    '# LLM Inference',
    '',
    '推理优化的整体技术方向，覆盖预填充和解码。',
    '',
    '## KV Cache Migration',
    '',
    '将缓存从 Prefill 节点迁移到 Decode 节点，可以避免重新计算前缀。',
    '关联：P/D Disaggregation',
    '',
    '## P/D Disaggregation',
    '',
    'Prefill 与 Decode 分离部署，通过缓存传输实现计算阶段解耦。',
    '',
    '## Gardening',
    '',
    'tomatoes and soil are unrelated to this query and should lose.',
  ].join('\n')
  const query = 'KV Cache 迁移需要传输哪些数据'
  const view = hierarchyView({ text: markdown, contextText: query, budget: 800, count: estimateTokens })
  assert.ok(view, 'a multi-block recall produces a view')
  assert.equal(view.grain, 'fact')
  assert.deepEqual(view.componentWeights, { ...DEFAULT_COMPONENT_WEIGHTS.fact })
  assert.equal(view.policyVersion, HIERARCHY_VIEW_VERSION)
  assert.ok(view.text.includes('主题：'), 'the model sees a topic, not a flat chunk')
  assert.ok(view.text.includes('子主题：KV Cache Migration') || view.text.includes('KV Cache Migration'), view.text)
  assert.ok(view.text.includes('路径：'), 'the path is visible without opening another store')
  assert.equal(view.text.includes('tomatoes'), false, 'an unrelated section is not dragged in')
  assert.ok(view.tokens <= 800, 'the rendered tree, footer included, stays inside the budget')
  assert.match(view.text, /hierarchy view kept \d+ of \d+ nodes/)
  const again = hierarchyView({ text: markdown, contextText: query, budget: 800, count: estimateTokens })
  assert.equal(again.text, view.text, 'the same recall and query render the same tree')
})

check('relation expansion crosses an explicit edge and stops at version and acl', () => {
  const nodes = [
    {
      nodeId: 'stale-parent',
      title: 'Old KV',
      text: '旧父节点不该挂上',
      version: 9,
      acl: 'team',
      scores: unitScores(0),
    },
    {
      nodeId: 'parent',
      parentId: 'stale-parent',
      title: 'KV Cache',
      text: '同版本父节点：缓存传输',
      version: 12,
      acl: 'team',
      scores: unitScores(0.2),
    },
    {
      nodeId: 'migration',
      parentId: 'parent',
      title: 'KV Cache Migration',
      text: '将缓存从 Prefill 节点迁移到 Decode 节点。',
      version: 12,
      acl: 'team',
      relatedIds: ['pd', 'stale-pd', 'other-acl'],
      scores: unitScores(1),
    },
    {
      nodeId: 'pd',
      title: 'P/D Disaggregation',
      text: 'Prefill 与 Decode 分离部署。',
      version: 12,
      acl: 'team',
      scores: unitScores(0),
    },
    {
      nodeId: 'stale-pd',
      title: 'Old P/D',
      text: '旧版本关联不该出现',
      version: 11,
      acl: 'team',
      scores: unitScores(0),
    },
    {
      nodeId: 'other-acl',
      title: 'Secret sibling',
      text: '其他权限不该出现',
      version: 12,
      acl: 'other',
      scores: unitScores(0),
    },
  ]
  const view = hierarchyView({
    nodes,
    contextText: 'KV Cache Migration 和 P/D 分离的关系',
    budget: 4000,
    count: (value) => String(value ?? '').length,
    componentWeights: { content: 1, path: 0, summary: 0, context: 0 },
    jointWeights: ZERO_JOINT,
  })
  assert.ok(view, 'relation query returns a view')
  assert.equal(view.grain, 'relation')
  assert.ok(view.text.includes('同版本父节点'), view.text)
  assert.ok(view.text.includes('关联：P/D Disaggregation'), view.text)
  assert.equal(view.text.includes('旧父节点不该挂上'), false, view.text)
  assert.equal(view.text.includes('旧版本关联不该出现'), false, view.text)
  assert.equal(view.text.includes('其他权限不该出现'), false, 'a different acl is not a seed and not an expansion')
  const reasons = Object.fromEntries(view.selected.map((node) => [node.nodeId, node.reason]))
  assert.equal(reasons.pd, 'related')
  assert.equal(reasons.parent, 'ancestor')
  assert.equal(view.reasons.related, 1, 'the view counts a section kept by a named edge')
  assert.equal(view.reasons.ancestor, 1, 'and one kept as a parent')
})

check('a fact question keeps a related page whose own text does not match', () => {
  const text = [
    '## KV Cache',
    '',
    'version: 1',
    '迁移需要传输块表。',
    '关联：Scheduling',
    '',
    '## Scheduling',
    '',
    'version: 1',
    '这块只记录值班表。',
    '',
    '## Secret',
    '',
    'version: 9',
    '别的版本不该出现。',
    '关联：KV Cache',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 800,
    count: estimateTokens,
  })
  assert.ok(view)
  assert.equal(view.grain, 'fact')
  assert.match(view.text, /迁移需要传输块表/)
  assert.match(view.text, /这块只记录值班表/)
  assert.equal(view.text.includes('别的版本不该出现'), false)
})

check('summary grain prefers the shallow node over a deeper fact', () => {
  const nodes = normalizeHierarchyNodes([
    { nodeId: 'topic', title: 'Inference', text: '推理优化的整体技术方向', level: 1, scores: unitScores(0, { summary: 1 }) },
    { nodeId: 'detail', parentId: 'topic', title: 'Migration', text: '具体传输字段列表', level: 3, scores: unitScores(0, { summary: 0.2 }) },
  ])
  const scored = scoreHierarchyNodes({
    nodes,
    grain: 'summary',
    contextText: '概括推理优化的整体技术方向',
    componentWeights: { content: 0, path: 0, summary: 1, context: 0 },
    jointWeights: { ...ZERO_JOINT, hierarchy: 1 },
  })
  const topic = scored.find((node) => node.nodeId === 'topic')
  const detail = scored.find((node) => node.nodeId === 'detail')
  assert.ok(topic.hierarchy > detail.hierarchy, 'summary questions prefer the shallower node')
  assert.ok(topic.joint > detail.joint)
})

check('nothing relevant returns null so the governor can truncate', () => {
  const view = hierarchyView({
    text: '## Alpha\n\nalpha tomatoes\n\n## Beta\n\nbeta soil',
    contextText: 'lib/governor.js token budget',
    budget: 500,
  })
  assert.equal(view, null)
})

const RECALL = [
  '# LLM Inference',
  '',
  '推理优化的整体技术方向，覆盖预填充和解码阶段的资源调度。',
  '',
  '## KV Cache Migration',
  '',
  '将缓存从 Prefill 节点迁移到 Decode 节点，可以避免重新计算前缀。lib/governor.js 记录了这次 token budget 的约束。',
  '',
  '## Gardening',
  '',
  'tomatoes and soil are unrelated to this question.',
  '',
  '## Scheduling',
  '',
  '另一段足够长的无关内容，用来把召回撑过本轮上限，这样层级视图才会被调用。'.repeat(12),
].join('\n')
const PROMPT = 'KV Cache 迁移需要传输哪些数据，同时看 lib/governor.js 的 token budget'
const METER = { mode: 'fast', measure: estimateTokens, count: estimateTokens, fastCount: estimateTokens }
const JOURNAL_FILE = join(scratch, 'storages', 'dsh-hindsight-tuner', 'tuner.jsonl')

function makeStats() {
  return {
    sources: {},
    stackTurns: 0,
    preSteps: 0,
    prestepErrors: 0,
    totalChars: 0,
    totalTokens: 0,
    turns: 0,
    seen: 0,
    lastTurnTokens: 0,
    maxTurnTokens: 0,
    scenarios: {},
    tiers: {},
    capped: 0,
    dropped: 0,
    trimmedTokens: 0,
    viewTurns: 0,
    viewKept: 0,
    viewOmitted: 0,
    reentered: 0,
    deltas: 0,
    deltaSaved: 0,
    repeatSkips: 0,
    savedTokens: 0,
    lastRepeat: 0,
  }
}

async function governOnce(settings, sessionId, history = [], recallText = RECALL) {
  const stats = makeStats()
  const governor = createGovernor({
    maxInjectTokens: 260,
    budgetPolicy: 'off',
    repeatPolicy: 'inject',
    repeatThreshold: 0.9,
    verifyReminder: false,
    viewContextMessages: 8,
    sourceKind: 'plugin:hindsight',
    decisionTrace: false,
    ...settings,
  }, stats, METER, {})
  const decision = await governor.onPreStep(
    { agent: { session: { header: { id: sessionId, cwd: scratch } } } },
    async () => ({
      kind: 'enter',
      messages: [
        ...history,
        { id: `${sessionId}-h`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: PROMPT }] },
        {
          id: `${sessionId}-r`,
          role: 'user',
          source: { kind: 'plugin:hindsight', form: 'recall' },
          content: [{ type: 'text', text: recallText }],
        },
      ],
    }),
  )
  const message = decision?.messages?.find((entry) => entry?.source?.kind === 'plugin:hindsight')
  const text = Array.isArray(message?.content)
    ? (message.content.find((block) => block?.type === 'text')?.text ?? '')
    : String(message?.content ?? '')
  return { stats, governor, text }
}

function journalEvents(sessionId) {
  flushJournal()
  if (!existsSync(JOURNAL_FILE)) return []
  return readFileSync(JOURNAL_FILE, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter((entry) => entry?.session === sessionId)
}

await checkAsync('the internal hit marker never reaches the model', async () => {
  const recall = [
    '## Architecture (pageId: p1)',
    '',
    '命中：是',
    '',
    '打分：0.900',
    '',
    '迁移需要传输块表。',
    '',
    '- [observation] 另一个事实也到达了 ‹s=0.9300›',
  ].join('\n')
  // The payload fits, so no view runs: this is the path where a marker could
  // slip through, because the compiler never sees the text.
  const fits = await governOnce({ viewPolicy: 'hierarchy', maxInjectTokens: 4000 }, 'marker-fit-gov', [], recall)
  try {
    assert.match(fits.text, /迁移需要传输块表/)
    assert.match(fits.text, /另一个事实也到达了/)
    assert.equal(fits.text.includes('命中'), false, 'a delivered payload carries no internal marker')
    assert.equal(fits.text.includes('打分：'), false, 'the page search score never reaches the model')
    assert.equal(fits.text.includes('‹s='), false, 'the recall semantic marker never reaches the model')
    assert.equal(fits.stats.viewTurns, 0, 'the payload fit, so no view ran')
  } finally {
    fits.governor.dispose()
  }
})

await checkAsync('a later, overlapping turn compiles under the light tier', async () => {
  // The A3-H arm runs the adaptive tiers, so the view is not always compiled at
  // 2400. A repeat recall drops to the light ceiling and the tree has to fit
  // there; the first turn of a session always takes the deep ceiling.
  const stats = makeStats()
  const governor = createGovernor({
    maxInjectTokens: 2400,
    budgetPolicy: 'adaptive',
    budgetTiers: { light: 800, normal: 1400, deep: 2400 },
    repeatPolicy: 'inject',
    repeatThreshold: 0.99,
    verifyReminder: false,
    viewPolicy: 'hierarchy',
    viewContextMessages: 8,
    sourceKind: 'plugin:hindsight',
    decisionTrace: false,
  }, stats, METER, {})
  const blocks = []
  for (let index = 0; index < 60; index += 1) {
    blocks.push(`### 段 ${index}`, '', `迁移需要传输块表，第 ${index} 段补充说明。`, '')
  }
  const recall = ['## P (pageId: p1)', '', ...blocks].join('\n')
  const ask = async (turn) => {
    const decision = await governor.onPreStep(
      { agent: { session: { header: { id: 'tier-gov', cwd: scratch } } } },
      async () => ({
        kind: 'enter',
        messages: [
          { id: `tier-${turn}-u`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '迁移需要传输哪些数据' }] },
          { id: `tier-${turn}-r`, role: 'user', source: { kind: 'plugin:hindsight', form: 'recall' }, content: [{ type: 'text', text: recall }] },
        ],
      }),
    )
    const message = decision.messages.find((entry) => entry?.source?.kind === 'plugin:hindsight')
    return Array.isArray(message?.content)
      ? (message.content.find((block) => block?.type === 'text')?.text ?? '')
      : String(message?.content ?? '')
  }
  try {
    const first = await ask(1)
    assert.equal(stats.tiers.deep, 1, 'the first recall of a session takes the deep ceiling')
    assert.ok(estimateTokens(first) <= 2400, 'the first turn stays inside the deep ceiling')
    assert.equal(stats.viewTurns, 0, 'the first turn fits, so nothing is compiled')
    const second = await ask(2)
    assert.equal(stats.tiers.light, 1, 'a repeated recall drops to the light ceiling')
    assert.equal(stats.viewTurns, 1, 'the view runs at that ceiling')
    assert.ok(estimateTokens(second) <= 800, `the tree fits the light ceiling (got ${estimateTokens(second)})`)
    assert.match(second, /^(主题|子主题)：/m)
  } finally {
    governor.dispose()
  }
})

await checkAsync('a hierarchy view keeps the envelope framing intact', async () => {
  const { GLOBAL_PREF_OPEN, GLOBAL_PREF_CLOSE, MEMORY_ENVELOPE_CLOSE, VERIFY_REMINDER } = await import('../lib/envelope.js')
  const recall = [
    `${VERIFY_REMINDER}${GLOBAL_PREF_OPEN}`,
    '- [world] 用户偏好：只访问本地服务。',
    '- [observation] 回答用中文。',
    GLOBAL_PREF_CLOSE,
    '',
    '## Page (pageId: p1)',
    '',
    '迁移需要传输块表。',
    '',
    '## Filler (pageId: p2)',
    '',
    '无关内容。'.repeat(200),
  ].join('\n') + MEMORY_ENVELOPE_CLOSE
  const stats = makeStats()
  const governor = createGovernor({
    maxInjectTokens: 300,
    budgetPolicy: 'off',
    repeatPolicy: 'inject',
    repeatThreshold: 0.9,
    verifyReminder: true,
    viewPolicy: 'hierarchy',
    viewContextMessages: 8,
    sourceKind: 'plugin:hindsight',
    decisionTrace: false,
  }, stats, METER, {})
  try {
    const decision = await governor.onPreStep(
      { agent: { session: { header: { id: 'env-gov', cwd: scratch } } } },
      async () => ({
        kind: 'enter',
        messages: [
          { id: 'env-h', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '迁移需要传输哪些数据' }] },
          { id: 'env-r', role: 'user', source: { kind: 'plugin:hindsight', form: 'recall' }, content: [{ type: 'text', text: recall }] },
        ],
      }),
    )
    const message = decision.messages.find((entry) => entry?.source?.kind === 'plugin:hindsight')
    const text = Array.isArray(message?.content)
      ? (message.content.find((block) => block?.type === 'text')?.text ?? '')
      : String(message?.content ?? '')
    assert.ok(estimateTokens(text) <= 300, `the framed payload stays inside the ceiling (got ${estimateTokens(text)})`)
    assert.equal(stats.viewTurns, 1, 'the hierarchy view ran under the envelope')
    assert.equal(text.includes(VERIFY_REMINDER.split('\n')[0]), true, 'the unverified-memory prefix survives')
    assert.equal(text.includes(GLOBAL_PREF_OPEN), true, 'the global-pref heading survives')
    assert.equal(text.includes(GLOBAL_PREF_CLOSE), true, 'the global-pref footer survives')
    assert.equal(text.trimEnd().endsWith(MEMORY_ENVELOPE_CLOSE.trim()), true, 'the envelope still closes')
    assert.match(text, /主题：|子主题：/, 'the tree is inside the envelope')
    assert.equal(text.includes('迁移需要传输块表'), true)
  } finally {
    governor.dispose()
  }
})

await checkAsync('a realistic oversized payload still lands inside the ceiling', async () => {
  // The other governor checks use a payload of a few hundred tokens. A bank
  // payload is tens of thousands, which is where the trim has to hold and where
  // the marker used to leak.
  const blocks = []
  for (let page = 0; page < 12; page += 1) {
    blocks.push(`## Page ${page} (pageId: p${page})`, '', `路径：Root/Page ${page}`, '')
    for (let line = 0; line < 90; line += 1) {
      blocks.push(`迁移需要传输块表，第 ${page}-${line} 段说明，附带足够长的填充文字让载荷变大。`, '')
    }
  }
  const recall = blocks.join('\n')
  const stats = makeStats()
  const governor = createGovernor({
    maxInjectTokens: 2400,
    budgetPolicy: 'off',
    repeatPolicy: 'inject',
    repeatThreshold: 0.9,
    verifyReminder: false,
    viewPolicy: 'hierarchy',
    viewContextMessages: 8,
    sourceKind: 'plugin:hindsight',
    decisionTrace: false,
  }, stats, METER, {})
  try {
    const before = estimateTokens(recall)
    assert.ok(before > 2400 * 4, `the fixture has to be far over the ceiling (got ${before})`)
    const decision = await governor.onPreStep(
      { agent: { session: { header: { id: 'big-gov', cwd: scratch } } } },
      async () => ({
        kind: 'enter',
        messages: [
          { id: 'big-h', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: PROMPT }] },
          { id: 'big-r', role: 'user', source: { kind: 'plugin:hindsight', form: 'recall' }, content: [{ type: 'text', text: recall }] },
        ],
      }),
    )
    const message = decision.messages.find((entry) => entry?.source?.kind === 'plugin:hindsight')
    const text = Array.isArray(message?.content)
      ? (message.content.find((block) => block?.type === 'text')?.text ?? '')
      : String(message?.content ?? '')
    assert.ok(estimateTokens(text) <= 2400, `the delivered payload stays inside the ceiling (got ${estimateTokens(text)})`)
    assert.equal(stats.viewTurns, 1, 'the view ran instead of plain truncation')
    assert.ok(stats.viewOmitted > 0, 'the view reports what it dropped')
    assert.equal(text.includes('命中'), false)
    assert.match(text, /^(主题|子主题)：/m)
    assert.match(text, /hierarchy view kept/)
  } finally {
    governor.dispose()
  }
})

await checkAsync('the governor delivers a hierarchy view only when opted in', async () => {
  const hierarchy = await governOnce({ viewPolicy: 'hierarchy' }, 'hierarchy-gov')
  try {
    assert.match(hierarchy.text, /hierarchy view kept/)
    assert.match(hierarchy.text, /主题：/)
    assert.equal(estimateTokens(hierarchy.text) <= 260, true)
    assert.equal(hierarchy.text.includes('tomatoes'), false)
    assert.equal(hierarchy.text.includes('另一段足够长'), false)
    assert.equal(hierarchy.stats.viewTurns, 1)
    const row = journalEvents('hierarchy-gov').find((entry) => entry.event === 'inject_view')
    assert.ok(row, 'hierarchy selection is journaled')
    assert.equal(row.policy, 'hierarchy')
    assert.equal(row.grain, 'fact')
    assert.equal(row.policyVersion, HIERARCHY_VIEW_VERSION)
    assert.deepEqual(row.componentWeights, { ...DEFAULT_COMPONENT_WEIGHTS.fact })
    assert.ok(row.reasons && row.reasons.seed >= 1, 'the journal says why a section was kept')
    assert.equal(
      Object.values(row.reasons).reduce((sum, value) => sum + value, 0),
      row.kept,
      'every kept section is attributed to one reason',
    )
    assert.equal(typeof row.evidence?.kept, 'number', 'the journal says how much evidence reached the model')
    assert.equal(typeof row.evidence?.rescued, 'number')
    assert.equal(typeof row.hits, 'number', 'the journal says how much of the tree came from the bank search')
  } finally {
    hierarchy.governor.dispose()
  }

  const truncate = await governOnce({ viewPolicy: 'truncate' }, 'truncate-gov')
  try {
    assert.equal(truncate.text.includes('hierarchy view'), false)
    assert.equal(truncate.stats.viewTurns, 0)
  } finally {
    truncate.governor.dispose()
  }

  const budgeted = await governOnce({ viewPolicy: 'budgeted' }, 'budgeted-gov')
  try {
    assert.match(budgeted.text, /budgeted view kept/)
    assert.equal(budgeted.text.includes('hierarchy view'), false)
  } finally {
    budgeted.governor.dispose()
  }

  const inferred = await governOnce({ retrievalPolicy: 'hierarchy' }, 'inferred-gov')
  try {
    assert.match(inferred.text, /hierarchy view kept/)
    assert.match(inferred.text, /主题：/)
    const row = journalEvents('inferred-gov').find((entry) => entry.event === 'inject_view')
    assert.equal(row?.policy, 'hierarchy')
    assert.equal(row?.inferred, true, 'default truncate follows hierarchy retrieval')
  } finally {
    inferred.governor.dispose()
  }

  const currentQuestion = await governOnce({ viewPolicy: 'hierarchy' }, 'current-grain-gov', [
    { id: 'older', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '概括 KV Cache Migration 和 P/D 分离的关系' }] },
  ])
  try {
    const row = journalEvents('current-grain-gov').find((entry) => entry.event === 'inject_view')
    assert.equal(row?.grain, 'fact', 'the newest question sets the weights, not the older relation turn')
    assert.deepEqual(row?.componentWeights, { ...DEFAULT_COMPONENT_WEIGHTS.fact })
  } finally {
    currentQuestion.governor.dispose()
  }

  const keptBudgeted = await governOnce({ retrievalPolicy: 'hierarchy', viewPolicy: 'budgeted' }, 'kept-budgeted-gov')
  try {
    assert.match(keptBudgeted.text, /budgeted view kept/)
    assert.equal(keptBudgeted.text.includes('hierarchy view'), false, 'an explicit budgeted view is not replaced')
  } finally {
    keptBudgeted.governor.dispose()
  }
})

check('hierarchyEvidenceFloorPct falls back to the full ceiling when nothing fits the reduced reserve', () => {
  const text = [
    '## Alpha (pageId: p1)',
    '',
    '路径：Root/Alpha',
    '',
    '证据：',
    '- 迁移需要传输块表。',
    '',
    '块表说明。'.repeat(18),
    '',
    '## Beta (pageId: p2)',
    '',
    '另一段无关文字。',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: '迁移需要传输哪些数据',
    budget: 140,
    count: estimateTokens,
    evidenceFloorPct: 50,
  })
  assert.ok(view, 'fallback to full ceiling still renders the page')
  assert.match(view.text, /主题：Alpha/, 'the structural node survived after clearing skipped candidates')
  assert.ok(view.tokens <= 140)
})

check('rescue-only path works with idf ranking and preserves rescued evidence', () => {
  const parts = ['## Huge (pageId: p1)', '', `路径：${'very-long-hierarchy-path/'.repeat(30)}`, '', '证据：', '- uniqueMarkerAlpha deployment profile is timeoutMs=4321.', '- generic deployment note about nothing.', '', 'deployment profile body text.']
  parts.push('', '## Other (pageId: p2)', '', 'unrelated filler.')
  const view = hierarchyView({
    text: parts.join('\n'),
    contextText: 'uniqueMarkerAlpha deployment profile',
    budget: 120,
    count: estimateTokens,
    evidenceRank: 'idf',
  })
  assert.ok(view, 'rescue-only renders an unmatched section')
  assert.match(view.text, /主题：未挂接证据/, 'rescue-only path emits orphan section')
  assert.match(view.text, /uniqueMarkerAlpha/, 'idf ranks the rare identifier first')
  assert.equal(view.evidence.kept >= 1, true, 'rescued evidence is not wiped by admitEvidence')
  assert.equal(view.evidence.rescued, view.evidence.kept)
  assert.ok(view.omitted >= 0)
})

check('orphanEvidenceLines rolls back evictions when rescue still cannot fit', () => {
  const text = [
    '## Kept (pageId: p1)',
    '',
    '证据：',
    '- deployment short fact 1.',
    '- deployment short fact 2.',
    '',
    'deployment profile summary.',
    '',
    '## Huge (pageId: p2)',
    '',
    '证据：',
    `- deployment profile ${'veryLongUnbreakableToken '.repeat(35)}`,
    '',
    'deployment '.repeat(60),
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: 'deployment profile',
    budget: 130,
    count: estimateTokens,
  })
  assert.ok(view)
  assert.match(view.text, /deployment short fact 1/, 'evicted line is restored when the huge rescue line cannot fit')
})

check('hasNegationCue handles uppercase, mixed-case, compound "must not"/"do not" overlap, and multi-cue lines', () => {
  assert.equal(hasNegationCue('The legacy profile is NOT the deployment profile.', 'deployment profile'), true)
  assert.equal(hasNegationCue('deployment profile (DEPRECATED).', 'deployment profile'), true)
  assert.equal(hasNegationCue('Retired deployment profile config.', 'deployment profile'), true)
  assert.equal(hasNegationCue('Active deployment profile config.', 'deployment profile'), false)
  assert.equal(hasNegationCue('You must not read deploy.', 'deploy'), true, 'not sub-span inside "must not" still reaches NEGATION_BEFORE=10')
  assert.equal(hasNegationCue('You must not inspect deploy.', 'deploy'), false, 'outside NEGATION_BEFORE=10 stays false')
  assert.equal(hasNegationCue('We do not edit deploy.', 'deploy'), true, 'not sub-span inside "do not" still reaches NEGATION_BEFORE=10')
  assert.equal(hasNegationCue('Old policy unrelated here; deployment profile is deprecated.', 'deployment profile'), true, 'second negation cue near term still matches')
})

check('zero-signal payload with evidence lines declines to null', () => {
  const text = [
    '## Page A (pageId: p1)',
    '',
    '证据：',
    '- apple banana cherry.',
    '',
    'fruit salad recipe.',
    '',
    '## Page B (pageId: p2)',
    '',
    'more fruit notes.',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: 'quantum entanglement eigenvalues',
    budget: 300,
    count: estimateTokens,
  })
  assert.equal(view, null, 'score-0 evidence is not rescued for an unrelated query')
})

check('propagateStale propagates to nested subsection bodies and foldUnattached splits merged memories', () => {
  const nodes = nodesFromMarkdown([
    '## Stale Page (pageId: p1)',
    '',
    '过期：是',
    '',
    '### Nested Subsection',
    '',
    '子节正文。',
  ].join('\n'))
  const nestedBody = nodes.find((node) => String(node.body).includes('子节正文'))
  assert.equal(nestedBody?.stale, true, 'nested subsection body inherits stale from ancestor page')

  const unattached = nodesFromMarkdown([
    '## 未挂接证据',
    '',
    '- 主事实A (2026-11-29 09:26: 补充B) (2026-11-29 05:40: 补充C)',
  ].join('\n'))
  assert.equal(unattached.length, 1)
  assert.equal(unattached[0].evidenceLines.length, 3, 'foldUnattached splits merged memory groups')
  const view = hierarchyView({
    text: ['## 未挂接证据', '', '- 主事实A (2026-11-29 09:26: 补充B) (2026-11-29 05:40: 补充C)'].join('\n'),
    contextText: '主事实A 补充B',
    budget: 300,
    count: estimateTokens,
  })
  assert.ok(view, 'a single 未挂接证据 node with split bullets can compile')
  assert.equal(view.evidence.kept >= 2, true)
})

check('rescued lines merged into an existing 未挂接证据 section count as rescued and are not double-counted as dropped', () => {
  const text = [
    '## Small (pageId: p1)',
    '',
    '证据：',
    '- deployment fact one.',
    '',
    'deployment summary.',
    '',
    '## 未挂接证据',
    '',
    '- deployment existing unattached.',
    '',
    '## Huge (pageId: p2)',
    '',
    `路径：${'very-long-hierarchy-path/'.repeat(30)}`,
    '',
    '证据：',
    '- deployment rescued from oversized page.',
    '',
    'deployment summary on oversized page.',
  ].join('\n')
  const view = hierarchyView({
    text,
    contextText: 'deployment',
    budget: 180,
    count: estimateTokens,
  })
  assert.ok(view)
  assert.match(view.text, /deployment rescued from oversized page/)
  assert.ok(view.evidence.rescued >= 1, 'merged rescue lines increment evidence.rescued')
  assert.equal(view.evidence.dropped, 0, 'rescued lines are not double-counted as dropped')
})

await checkAsync('normalizeConfig, validateSettings and apply reset invalid hierarchy knobs', async () => {
  const bad = normalizeConfig({
    hierarchyReadAhead: 'false',
    hierarchyEvidenceFloorPct: 99,
    hierarchyEvidenceRank: 'bogus',
    hierarchyEvidenceNegation: 'nope',
  }, {
    HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD: 'maybe',
    HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_FLOOR_PCT: '61',
    HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_RANK: 'unknown',
    HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_NEGATION: 'invalid',
  })
  const checked = validateSettings(bad)
  const fields = new Set(checked.issues.map((issue) => issue.field))
  assert.equal(fields.has('hierarchyReadAhead'), true)
  assert.equal(fields.has('hierarchyEvidenceFloorPct'), true)
  assert.equal(fields.has('hierarchyEvidenceRank'), true)
  assert.equal(fields.has('hierarchyEvidenceNegation'), true)

  const rawBad = normalizeConfig({
    hierarchyReadAhead: 'false',
    hierarchyEvidenceNegation: 'false',
  }, {})
  assert.equal(rawBad.hierarchyReadAhead, 'false', 'string "false" is not coerced to boolean true')
  assert.equal(rawBad.hierarchyEvidenceNegation, 'false')

  let statusTool = null
  const disposers = []
  const ctx = {
    on() { return () => {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    inject(_deps, cb) {
      cb({
        tools: { register(desc) { if (desc.name === 'hindsight_tuner') statusTool = desc } },
        commands: { register() {} },
        agents: {},
        webServer: null,
        connection: null,
      })
      return () => {}
    },
  }
  try {
    apply(ctx, {
      memoryLane: 'off',
      autoTune: false,
      hierarchyReadAhead: 'false',
      hierarchyEvidenceFloorPct: 99,
      hierarchyEvidenceRank: 'bogus',
      hierarchyEvidenceNegation: 'nope',
    })
    assert.ok(statusTool)
    const status = JSON.parse(await statusTool.execute({ action: 'status', json: true }, {}))
    const reported = new Set((status.settingsIssues ?? []).map((issue) => issue.field))
    assert.equal(reported.has('hierarchyReadAhead'), true)
    assert.equal(reported.has('hierarchyEvidenceFloorPct'), true)
    assert.equal(reported.has('hierarchyEvidenceRank'), true)
    assert.equal(reported.has('hierarchyEvidenceNegation'), true)
  } finally {
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch {}
    }
  }
})

check('parentContextLine skips 命中/ASCII control lines, fuseHierarchyChannels strips CRLF pageId, rebasePaths respects explicit paths', () => {
  assert.equal(parentContextLine('命中：是\n路径: Foo\n实际父页摘要。'), '实际父页摘要。')

  const fused = fuseHierarchyChannels({
    pagesText: '## Architecture (pageId: pageid-token)\r\n\r\nModule details only.\r\n',
    recallText: '- pageid token note',
  })
  assert.equal(fused.attached, 0, 'CRLF heading strips (pageId: ...) cleanly so pageid does not match')
  assert.equal(fused.unattached, 1)

  const nodes = nodesFromMarkdown('# Root\n\n## Child (pageId: p1)\n\n路径：custom/path\n\n### Leaf\n\nBody text.')
  const child = nodes.find((node) => node.title === 'Child (pageId: p1)')
  const leafHeading = nodes.find((node) => node.title === 'Leaf')
  assert.equal(child?.path, 'custom/path', 'explicit path on nested heading is preserved')
  assert.equal(leafHeading?.path, 'custom/path/Leaf', 'descendant inherits preserved explicit path')
})

check('hierarchyView and fuseHierarchyChannels preserve duplicate/evidence/eviction semantics and scale cleanly on 40 pages', () => {
  const pages = []
  for (let p = 0; p < 40; p += 1) {
    const hit = p % 4 === 0 ? '命中：是\n\n' : ''
    const code = p % 6 === 0 ? '```js\nexport const workerRetryMs = 3000\n```\n\n' : ''
    pages.push(
      `## Service Page ${p} (pageId: page-${p})\n\n` +
      `路径：architecture/services/service-${p}\n\n` +
      hit +
      `证据：[${p}-0] The deployment profile uses rolling upgrade in service/deploy-controller.js commit abcdef${p}0.\n\n` +
      `证据：[${p}-1] The legacy deployment profile is not used for production rollback in worker ${p}.\n\n` +
      code +
      `ok\n\n` +
      `Shared deployment invariant: rollback must keep health checks green across canary pods.\n\n` +
      `This service handles deployment profile validation and budget governance for worker ${p}.`,
    )
  }
  const pagesText = pages.join('\n\n')
  const bullets = []
  for (let b = 0; b < 60; b += 1) {
    if (b % 10 === 0) {
      bullets.push('- Shared deployment invariant: rollback must keep health checks green across canary pods.')
    } else if (b % 10 === 5) {
      bullets.push(`- Unmatched distinct recall clue #${b} about unrelated botany watering schedule`)
    } else {
      bullets.push(`- [fact] Service Page ${b % 40} deployment profile validation for worker ${b % 40} rule #${b}`)
    }
  }
  const recallText = `## Hindsight recalled memories\n\n${bullets.join('\n')}`
  const query = 'Check deployment profile rollback in service/deploy-controller.js for worker 12 with evidenceFloorPct and budget governance'

  const started = performance.now()
  const fused = fuseHierarchyChannels({ pagesText, recallText })
  const viewDefault = hierarchyView({ text: fused.text, contextText: query, budget: 2400 })
  const viewTight = hierarchyView({
    text: fused.text,
    contextText: query,
    budget: 900,
    evidenceRank: 'idf',
    evidenceNegation: true,
    evidenceFloorPct: 30,
  })
  const elapsed = performance.now() - started

  assert.ok(fused.text && fused.attached > 0 && fused.deduped >= 6 && fused.unattached >= 6)
  assert.ok(viewDefault && viewDefault.kept > 0 && viewDefault.tokens <= 2400)
  assert.ok(viewTight && viewTight.kept > 0 && viewTight.tokens <= 900)
  assert.ok(viewTight.evidence.kept > 0, 'IDF + negation + evidenceFloorPct keeps high-signal evidence under tight ceiling')
  assert.equal(elapsed < 500, true, `40-page fuse + 2x hierarchyView took ${elapsed.toFixed(1)}ms`)
})

console.log('hierarchy-view: all checks passed')

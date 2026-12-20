#!/usr/bin/env node
/**
 * Left-overview render tests (v0.51).
 *
 * The left page is a dsh-context-style aggregate dashboard. These
 * checks execute the browser bundle in a VM with a tiny React-compatible hook
 * runtime, feed it a synthetic snapshot, and walk the returned element tree:
 *
 *   - the left mount renders the overview title, version chip, KPI band beside
 *     the 7-day chart, composition donut, ranked entity/tag/operation lists,
 *     and a searchable session board;
 *   - growth and document cards receive the snapshot itself, so a non-empty
 *     series is not rendered as empty;
 *   - it never renders the current session's injection card/runtime;
 *   - the conversation mount still renders the full dashboard with that card.
 *
 * No DOM, network, or real React; run: `node test/left-overview.mjs`.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(ROOT, 'lib', 'ui-client.js'), 'utf8')

function localNoonDaysAgo(days) {
  const date = new Date()
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() - days)
  return date
}
const earlierDate = localNoonDaysAgo(5)
const peakDate = localNoonDaysAgo(1)
const earlierIso = earlierDate.toISOString()
const peakIso = peakDate.toISOString()
const peakMonthDay = `${peakDate.getMonth() + 1}/${peakDate.getDate()}`

const snapshot = {
  ok: true,
  generatedAt: new Date().toISOString(),
  bank: {
    id: 'test-bank',
    project: 'p',
    nodes: 12,
    observations: 3,
    documents: 4,
    pendingConsolidation: 1,
    failedOperations: 3,
    operationsByStatus: { completed: 8, failed: 3, cancelled: 1 },
    factTypes: { world: 2, experience: 1, observation: 3 },
    linkTypes: { entity: 2, semantic: 4 },
  },
  pages: { count: 2, folderCount: 1, staleCount: 0, freshCount: 2, rows: [] },
  documents: {
    rows: [{ id: 'doc-1', source: 'chat', label: 'note', updatedAt: '2026-11-25T00:00:00.000Z', textLength: 12, memoryUnits: 1, sessionId: 'session-aaaaaaaaaaaaaaaaaaaaaaaa' }],
    totals: { sessions: 2, documents: 6 },
    sources: [{ source: 'chat', count: 5 }, { source: null, count: 2 }],
    sessions: [
      { id: 'session-aaaaaaaaaaaaaaaaaaaaaaaa', documents: 5, memoryUnits: 9, lastAt: '2026-11-25T00:00:00.000Z' },
      { id: 'session-bbbbbbbbbbbbbbbbbbbbbbbb', documents: 1, memoryUnits: 1, lastAt: '2026-11-20T00:00:00.000Z' },
    ],
  },
  growth: {
    ok: true,
    rows: [{ at: earlierIso, total: 1, observation: 0, experience: 1, world: 0 }],
    heatmap: {
      ok: true,
      period: '90d',
      rows: [
        { at: earlierIso, total: 1, observation: 0, experience: 1, world: 0 },
        { at: peakIso, total: 4, observation: 1, experience: 2, world: 1 },
      ],
    },
  },
  operations: {
    ok: true,
    rows: [{ id: 'op-1', taskType: 'retain', status: 'completed', updatedAt: '2026-11-25T00:00:00.000Z' }],
    averageDurationMs: null,
    durationSamples: 0,
    failures: {
      ok: true,
      total: 3,
      rows: [
        { taskType: 'refresh_mental_model', updatedAt: '2026-11-25T00:00:00.000Z', timeoutSeconds: 300, stage: 'mental_model_retraction_ops', message: null },
        { taskType: 'refresh_mental_model', updatedAt: '2026-11-24T00:00:00.000Z', timeoutSeconds: 300, stage: 'mental_model_retraction_ops', message: null },
        { taskType: 'refresh_mental_model', updatedAt: '2026-11-23T00:00:00.000Z', timeoutSeconds: 300, stage: 'reflect', message: null },
      ],
    },
  },
  server: { health: { ok: true, latencyMs: 3 }, mode: 'daemon', apiUrl: 'http://127.0.0.1:9077' },
  memories: { ok: true, total: 0, rows: [] },
  entities: { ok: true, total: 1, rows: [{ id: 'e1', name: 'tuner', mentions: 4, lastSeen: '2026-11-25T00:00:00.000Z' }] },
  tags: { ok: true, total: 1, rows: [{ tag: 'harness:dsh', count: 3 }] },
  globalBank: {
    configured: true,
    recall: true,
    sharedWithProject: false,
    ok: true,
    nodes: 6,
    observations: 4,
    lastMemoryWriteAt: '2026-11-25T00:00:00.000Z',
    rows: [{ id: 'g1', text: '回答使用中文', updatedAt: '2026-11-25T00:00:00.000Z' }],
  },
  injection: { history: {}, budgetTiers: null, autoInject: 'recall', maxInjectTokens: 2400 },
  runtime: { session: { turns: 2, lastTokens: 10, capped: 0 } },
}

function createRenderHarness(data = snapshot) {
  let hookIndex = 0
  let dirty = false
  const hooks = []
  let effects = []
  const sameDeps = (left, right) => Boolean(left && right && left.length === right.length && left.every((value, index) => Object.is(value, right[index])))
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? null, children: children.flat(), rawChildren: children }),
    memo: (component) => component,
    Fragment: Symbol.for('react.fragment'),
    useState(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], (value) => { hooks[index] = value; dirty = true }]
    },
    useRef(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = { current: initial ?? null }
      return hooks[index]
    },
    useMemo(factory, deps) {
      const index = hookIndex++
      const previous = hooks[index]
      if (!previous || !sameDeps(previous.deps, deps)) hooks[index] = { deps, value: factory() }
      return hooks[index].value
    },
    useCallback(callback) { hookIndex += 1; return callback },
    useEffect(fn, deps) {
      const index = hookIndex++
      const previous = hooks[index]
      if (!previous || !sameDeps(previous.deps, deps)) {
        hooks[index] = { deps, fn }
        effects.push(fn)
      }
    },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: (entry) => { sandbox.entry = entry } } },
    document: {
      getElementById: () => ({ id: 'style' }),
      createElement: () => ({ id: '' }),
      head: { appendChild: () => {} },
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => data }),
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    URL,
    URLSearchParams,
    console,
    Date,
    JSON,
    Math,
    Promise,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/ui-client.js' })
  const registrations = []
  const ctx = {
    slots: {
      inject(name, factory) { return factory() },
      register(descriptor, component) {
        registrations.push({ slot: descriptor.name, key: descriptor.key ?? descriptor.id, component })
        return () => {}
      },
    },
    effect(factory) { return factory() },
    inject(deps, factory) { return factory(ctx) },
    sidebarRightTabs: { register: () => () => {} },
  }
  sandbox.entry.factory(() => react).apply(ctx)

  function mount(slot, key) {
    const entry = registrations.find((item) => item.slot === slot && item.key === key)
    assert.ok(entry, `${slot}/${key} must be registered`)
    return entry.component
  }

  async function render(component, props = {}) {
    hookIndex = 0
    effects = []
    dirty = false
    let element = component(props)
    for (const effect of effects) effect()
    await new Promise((resolve) => setTimeout(resolve, 20))
    hookIndex = 0
    effects = []
    element = component(props)
    for (const effect of effects) effect()
    await new Promise((resolve) => setTimeout(resolve, 20))
    hookIndex = 0
    effects = []
    return component(props)
  }

  return { mount, render, react }
}

function collectText(react, element) {
  const texts = []
  const visit = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return }
    if (Array.isArray(node)) { for (const child of node) visit(child); return }
    if (typeof node === 'object' && 'type' in node) {
      if (typeof node.props?.placeholder === 'string') texts.push(node.props.placeholder)
      if (typeof node.type === 'function') visit(node.type({ ...(node.props ?? {}), children: node.children }))
      else for (const child of node.children ?? []) visit(child)
    }
  }
  visit(element)
  return texts.join(' | ')
}

function assertValidListKeys(element) {
  const visitList = (list) => {
    const seen = new Set()
    for (const item of list) {
      if (item === null || item === undefined || typeof item === 'boolean') continue
      if (Array.isArray(item)) {
        visitList(item)
        continue
      }
      if (typeof item === 'object' && 'type' in item) {
        const key = item.props?.key
        assert.ok(
          (typeof key === 'string' && key.length > 0) || (typeof key === 'number' && Number.isFinite(key)),
          `mapped element must carry a non-empty key prop (type=${String(item.type)})`,
        )
        assert.equal(seen.has(key), false, `duplicate React key in list: ${String(key)}`)
        seen.add(key)
        visitNode(item)
      }
    }
  }
  const visitNode = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (Array.isArray(node)) {
      if (node._forwarded) {
        for (const item of node) {
          if (Array.isArray(item)) visitList(item)
          else visitNode(item)
        }
      } else {
        visitList(node)
      }
      return
    }
    if (typeof node === 'object' && 'type' in node) {
      if (typeof node.type === 'function') {
        const raw = node.rawChildren ?? []
        const forwarded = raw.length === 0
          ? undefined
          : (raw.length === 1 ? raw[0] : Object.assign([...raw], { _forwarded: true }))
        visitNode(node.type({ ...(node.props ?? {}), children: forwarded }))
        return
      }
      const list = Array.isArray(node.rawChildren) ? node.rawChildren : (node.children ?? [])
      for (const child of list) {
        if (Array.isArray(child)) visitNode(child)
        else visitNode(child)
      }
    }
  }
  visitNode(element)
}

const harness = createRenderHarness()
const checks = []
async function check(name, body) {
  await body()
  checks.push(name)
  console.log(`ok   ${name}`)
}

await check('left mount renders the overview', async () => {
  const text = collectText(harness.react, await harness.render(harness.mount('main', 'memory-system')))
  for (const expected of ['记忆系统总览', 'v0.223.0', '结论', '最近 8 周有 2 天写入', `最多 ${peakMonthDay}（4 条）`, '点击只看当天', '失败 3 次里，最多是心智模型 · 撤回（2）', '已加载文档里，会话最多（5 篇）', '全局偏好', '自动召回', '回答使用中文', '记忆节点', '活跃会话', '7 日新增', '活跃度', '最近 8 周', '周一', '共 5 条', '记忆构成', '链接构成', '语义', '实体', 'tuner', '标签', 'DSH 运行时', '操作状态', '失败', '已取消', '失败原因', '心智模型 · 撤回', '超时 300 秒', '心智模型 · 反思', '文档来源', '未标注', '记忆单元', '搜索会话', '最近活跃', '文档数', '跨会话记忆', '会话 · note']) {
    assert.ok(text.includes(expected), `left overview must render ${expected}`)
  }
  assert.ok(!text.includes('暂无新增记忆'), 'growth chart must receive the snapshot, not a wrapper')
  assert.ok(text.includes('点击某天，只看当天有写入的会话'), 'left chart can filter the session board')
})

await check('left mount omits session-bound injection/runtime', async () => {
  const text = collectText(harness.react, await harness.render(harness.mount('main', 'memory-system')))
  assert.ok(!text.includes('当前会话'), 'left overview must not render the current-session block')
  assert.ok(!text.includes('注入预算'), 'left overview must not render the injection budget card')
})

await check('conversation mount keeps the full dashboard', async () => {
  const text = collectText(harness.react, await harness.render(harness.mount('conversation.view', 'hindsight-tuner')))
  assert.ok(!text.includes('最近 8 周有'), 'the reading stays on the left overview')
  assert.ok(text.includes('v0.223.0'), 'conversation view shows the client version chip')
  assert.ok(text.includes('注入预算'), 'conversation view must keep the injection budget card')
  assert.ok(text.includes('当前会话'), 'conversation view must keep the current-session block')
})

await check('the injection card shows the hierarchy counters when they exist', async () => {
  // The counters are zero for a journal that never opted in, and the card must
  // not grow a heading for them. With turns recorded it shows the block.
  const plain = collectText(harness.react, await harness.render(harness.mount('conversation.view', 'hindsight-tuner')))
  assert.ok(!plain.includes('层级检索'), 'no hierarchy block without the counters')
  const withCounters = { ...snapshot }
  withCounters.retrieval = {
    hierarchy: { turns: 3, views: 2, hits: 7, attached: 9, unattached: 1, evidenceKept: 4, evidenceDropped: 2 },
  }
  const harnessWith = createRenderHarness(withCounters)
  const text = collectText(harnessWith.react, await harnessWith.render(harnessWith.mount('conversation.view', 'hindsight-tuner')))
  assert.ok(text.includes('层级检索'), 'the block is rendered')
  assert.ok(text.includes('4/6 条送达'), 'kept over total evidence')
  assert.ok(text.includes('命中段'), 'the hit count is named')
})

await check('sidebar mount shows the same version chip', async () => {
  const text = collectText(harness.react, await harness.render(harness.mount('sidebar.right.pane.tab', 'hindsight-tuner')))
  assert.ok(text.includes('v0.223.0'), 'right sidebar shows the client version chip')
  assert.ok(text.includes('记忆系统'), 'right sidebar keeps the memory dashboard')
})

await check('mapped lists render unique React keys across overview and conversation views', async () => {
  const richSnapshot = {
    ...snapshot,
    globalBank: {
      ...snapshot.globalBank,
      rows: [
        { id: null, text: '偏好条目甲：使用中文回复', updatedAt: null },
        { id: null, text: '偏好条目乙：变更后运行测试', updatedAt: null },
      ],
    },
  }
  const richHarness = createRenderHarness(richSnapshot)
  assertValidListKeys(await richHarness.render(richHarness.mount('main', 'memory-system')))
  assertValidListKeys(await richHarness.render(richHarness.mount('conversation.view', 'hindsight-tuner')))
})

console.log(`\nleft overview: ${checks.length} checks passed`)

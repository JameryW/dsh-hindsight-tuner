#!/usr/bin/env node
/**
 * Contract snapshot tests for the browser/host surfaces.
 *
 * v0.20.x moved the breakage risk of this plugin from backend hooks into the
 * frontend container APIs (five `@deepseek-ai/dsh-*` client injection points)
 * and the two same-origin routes the browser half consumes. When one of those
 * strings drifts upstream nothing throws at startup: the panel just disappears
 * or its fetches answer 404. This test pins that surface instead.
 *
 * `lib/ui-client.js` is a classic script (no imports), so it is loaded here the
 * way DSH loads it: a fake `window.__ModuleLoader__` captures the registered
 * module, `factory(require)` runs with a minimal fake React, and `apply(ctx)`
 * runs against a stub ctx that records slot registrations. Components are never
 * rendered, so no DOM or timers are exercised.
 *
 * The snapshot lives in test/fixtures/ui-contract.json and is compared deeply.
 * Regenerate it after an intentional contract change:
 *
 *   UPDATE_UI_CONTRACT=1 node test/contracts.mjs
 *
 * The same file also trickles `scripts/verify-live.mjs`'s exported helpers
 * through a loopback mock host, so the live classification is covered without a
 * real DSH (401 = route mounted, 404 = missing, refused connection = error).
 *
 * Zero dependencies. Run: node test/contracts.mjs
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { isLoopbackUrl, LOCAL_ONLY_ERROR } from '../lib/local-api.js'
import {
  classifyUiProbeStatus,
  parseUiTarget,
  probeUiRoutes,
  staticUiChecks,
} from '../scripts/verify-live.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CLIENT_FILE = join(ROOT, 'lib', 'ui-client.js')
const INDEX_FILE = join(ROOT, 'index.js')
const PACKAGE_FILE = join(ROOT, 'package.json')
const FIXTURE = join(HERE, 'fixtures', 'ui-contract.json')
const FIXTURE_LABEL = 'test/fixtures/ui-contract.json'
const PLUGIN_ID = '@jameryw/dsh-hindsight-tuner'
const UPDATING = process.env.UPDATE_UI_CONTRACT === '1'

// The five browser injection slots, in order. Order is part of the contract:
// the client module loader composes them before the plugin's `apply` runs.
const EXPECTED_CLIENT_INJECT = [
  '@deepseek-ai/dsh-api-remotes',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
]

// The same-origin routes: registered by index.js (host half), fetched by
// lib/ui-client.js (browser half). The browser uses relative `api/...` fetch
// targets, which resolve against the web GUI origin to these exact paths.
const ROUTES = {
  snapshot: '/api/hindsight-tuner/snapshot',
  page: '/api/hindsight-tuner/page',
}
const ROUTE_NAMES = ['snapshot', 'page']

// Loopback policy truth table. `allowed` is the intended behavior; `actual` is
// what `isLoopbackUrl` returns, so the snapshot catches policy drift in either
// direction while the assertion below still encodes the intent.
const LOOPBACK_TRUTH_TABLE = [
  { url: 'http://localhost:9077', allowed: true },
  { url: 'http://127.0.0.1:9077', allowed: true },
  { url: 'http://127.1.2.3/x', allowed: true },
  { url: 'http://[::1]:9077', allowed: true },
  { url: 'https://LOCALHOST', allowed: true },
  { url: 'http://10.0.0.1', allowed: false },
  { url: 'http://8.8.8.8', allowed: false },
  { url: 'ftp://127.0.0.1', allowed: false },
  { url: 'http://127.0.0.1.evil.com', allowed: false },
  { url: 'not a url', allowed: false },
  { url: '', allowed: false },
]

// --- loading the browser bundle without a browser ---------------------------

/** Resolve every function-valued field (label/title/description thunks) once. */
function resolveThunks(value, path, thunkPaths) {
  if (typeof value === 'function') {
    thunkPaths.push(path)
    return value()
  }
  if (Array.isArray(value)) {
    return Array.from(value, (item, index) => resolveThunks(item, `${path}[${index}]`, thunkPaths))
  }
  if (value && typeof value === 'object') {
    const resolved = {}
    for (const key of Object.keys(value).sort()) {
      resolved[key] = resolveThunks(value[key], path ? `${path}.${key}` : key, thunkPaths)
    }
    return resolved
  }
  return value
}

/**
 * Execute lib/ui-client.js in a `node:vm` context with fake window/document/
 * React/timers, then apply the returned plugin to a recording stub ctx.
 */
function loadUiClient() {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  const loadCalls = []
  const appendedStyles = []
  const requires = []
  const slotsInjected = []
  const registrations = []
  const effectLabels = []
  const hostInjectDeps = []
  const sidebarTabs = []

  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? null, children }),
    memo: (component) => component,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial ?? null }),
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    Fragment: Symbol.for('react.fragment'),
  }

  const documentStub = {
    getElementById: () => null,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    head: {
      appendChild: (node) => { appendedStyles.push({ tag: node.tag, id: node.id }) },
    },
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (entry) => { loadCalls.push(entry) },
      },
    },
    document: documentStub,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    // Any network path would mean the contract test rendered a panel; fail
    // loudly instead of hanging on a daemon that is not there.
    fetch: () => Promise.reject(new Error('the ui contract test must not fetch')),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    console,
    Date,
    JSON,
    Math,
    Promise,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/ui-client.js' })

  function fakeRequire(name) {
    requires.push(name)
    if (name === 'react') return react
    throw new Error(`lib/ui-client.js required an unexpected module: ${name}`)
  }

  const entry = loadCalls[0]
  assert.ok(entry, 'lib/ui-client.js must call window.__ModuleLoader__.load')
  assert.equal(typeof entry.factory, 'function', 'the module loader entry must carry a factory')
  const moduleExport = entry.factory(fakeRequire)
  assert.ok(moduleExport && typeof moduleExport === 'object', 'the loader factory must return the plugin module')

  const ctx = {
    slots: {
      inject(name, factory) {
        slotsInjected.push(name)
        const dispose = factory()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      register(descriptor, component) {
        const thunkPaths = []
        const resolved = resolveThunks(descriptor, '', thunkPaths)
        const slot = resolved.name
        delete resolved.name
        registrations.push({ slot, fields: resolved, thunkFields: thunkPaths, component: typeof component })
        return () => {}
      },
    },
    effect(factory, label) {
      effectLabels.push(typeof label === 'string' ? label : null)
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    inject(deps, factory) {
      hostInjectDeps.push(Array.from(deps ?? []))
      return factory(ctx)
    },
    sidebarRightTabs: {
      register(descriptor) {
        const thunkPaths = []
        sidebarTabs.push({ fields: resolveThunks(descriptor, '', thunkPaths), thunkFields: thunkPaths })
        return () => {}
      },
    },
  }

  moduleExport.apply(ctx)

  return {
    loadCalls,
    requires,
    moduleExport,
    slotsInjected,
    registrations,
    effectLabels,
    hostInjectDeps,
    sidebarTabs,
    appendedStyles,
  }
}

// --- contract snapshot ------------------------------------------------------

/** Extract the exact `api/...` fetch literal the browser bundle uses. */
function clientRouteLiteral(source, endpoint) {
  const pattern = new RegExp('[`\'"](\\/?api\\/hindsight-tuner\\/' + endpoint + ')')
  const match = source.match(pattern)
  return match ? match[1] : null
}

/** Extract the exact `path: '/api/...'` literal the host half registers. */
function hostRouteLiteral(source, route) {
  return source.includes(`path: '${route}'`) ? route : null
}

function packageContract(pkg) {
  return {
    name: pkg?.name ?? null,
    dshClientInject: Array.isArray(pkg?.dsh?.client?.inject) ? Array.from(pkg.dsh.client.inject) : null,
    dshClientPlatform: pkg?.dsh?.client?.platform ?? null,
    dshBundlePatch: pkg?.dsh?.bundle?.patch ?? null,
    exportsClient: pkg?.exports?.['./client'] ?? null,
    exportsRoot: pkg?.exports?.['.'] ?? null,
  }
}

function buildSnapshot() {
  const ui = loadUiClient()
  const clientSource = readFileSync(CLIENT_FILE, 'utf8')
  const indexSource = readFileSync(INDEX_FILE, 'utf8')
  const pkg = JSON.parse(readFileSync(PACKAGE_FILE, 'utf8'))
  const tab = ui.sidebarTabs[0] ?? null

  const clientRoutes = {}
  const clientSameOrigin = {}
  for (const name of ROUTE_NAMES) {
    const literal = clientRouteLiteral(clientSource, name)
    clientRoutes[name] = literal
    clientSameOrigin[name] = typeof literal === 'string' ? `/${literal.replace(/^\//, '')}` : null
  }
  const hostRoutes = {}
  for (const name of ROUTE_NAMES) hostRoutes[name] = hostRouteLiteral(indexSource, ROUTES[name])

  const snapshot = {
    loader: {
      id: ui.loadCalls[0]?.id ?? null,
      loads: ui.loadCalls.length,
    },
    module: {
      name: ui.moduleExport?.name ?? null,
      inject: Array.from(ui.moduleExport?.inject ?? []),
      exports: Object.keys(ui.moduleExport ?? {}).sort(),
      requires: Array.from(ui.requires),
    },
    slots: {
      injected: Array.from(ui.slotsInjected),
      registrations: ui.registrations,
    },
    sidebarRightTabs: tab
      ? {
          id: tab.fields.id ?? null,
          kind: tab.fields.kind ?? null,
          title: tab.fields.title ?? null,
          guide: tab.fields.guide ?? null,
          thunkFields: tab.thunkFields,
        }
      : null,
    effectLabels: ui.effectLabels,
    hostInjectDeps: ui.hostInjectDeps,
    routes: {
      client: clientRoutes,
      clientSameOrigin,
      host: hostRoutes,
    },
    package: packageContract(pkg),
    localApi: {
      error: LOCAL_ONLY_ERROR,
      loopback: LOOPBACK_TRUTH_TABLE.map((entry) => ({
        url: entry.url,
        allowed: entry.allowed,
        actual: isLoopbackUrl(entry.url),
      })),
    },
  }
  // The vm context has its own Array/Object prototypes; a JSON round-trip makes
  // every value a plain host value so deep comparison never trips on realms.
  return JSON.parse(JSON.stringify(snapshot))
}

// --- fixture comparison -----------------------------------------------------

function jsonKind(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function diffJson(expected, actual, path = '', out = []) {
  const expectedKind = jsonKind(expected)
  const actualKind = jsonKind(actual)
  if (expectedKind !== actualKind) {
    out.push({ path: path || '<root>', expected, actual })
    return out
  }
  if (expectedKind === 'array') {
    const length = Math.max(expected.length, actual.length)
    for (let index = 0; index < length; index += 1) {
      diffJson(expected[index], actual[index], `${path}[${index}]`, out)
    }
    return out
  }
  if (expectedKind === 'object') {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)])
    for (const key of keys) diffJson(expected[key], actual[key], path ? `${path}.${key}` : key, out)
    return out
  }
  if (!Object.is(expected, actual)) out.push({ path: path || '<root>', expected, actual })
  return out
}

function show(value) {
  return value === undefined ? 'undefined' : JSON.stringify(value)
}

function reportSnapshot(actual) {
  if (UPDATING) {
    mkdirSync(dirname(FIXTURE), { recursive: true })
    writeFileSync(FIXTURE, `${JSON.stringify(actual, null, 2)}\n`)
    console.log(`ok   ui-contract snapshot written to ${FIXTURE_LABEL}`)
    return
  }

  let expected
  try {
    expected = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  } catch (error) {
    console.error(`FAIL ui-contract snapshot (${FIXTURE_LABEL} unreadable: ${error.message})`)
    console.error(`     regenerate with: UPDATE_UI_CONTRACT=1 node test/contracts.mjs`)
    process.exitCode = 1
    return
  }

  const diffs = diffJson(expected, actual)
  if (diffs.length === 0) {
    console.log(`ok   ui-contract snapshot matches ${FIXTURE_LABEL}`)
    return
  }
  console.error(`FAIL ui-contract snapshot: ${diffs.length} difference(s) against ${FIXTURE_LABEL}`)
  for (const diff of diffs.slice(0, 30)) {
    console.error(`     ${diff.path}: expected ${show(diff.expected)}, found ${show(diff.actual)}`)
  }
  if (diffs.length > 30) console.error(`     ... ${diffs.length - 30} more difference(s)`)
  console.error(`     regenerate with: UPDATE_UI_CONTRACT=1 node test/contracts.mjs`)
  process.exitCode = 1
}

// --- assertions -------------------------------------------------------------

async function check(name, body) {
  try {
    await body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

const snapshot = buildSnapshot()
reportSnapshot(snapshot)

await check('the browser bundle registers one module with the pinned identity', () => {
  assert.equal(snapshot.loader.id, PLUGIN_ID, 'window.__ModuleLoader__.load carries the plugin id')
  assert.equal(snapshot.loader.loads, 1, 'the classic script registers exactly one module')
  assert.equal(snapshot.module.name, PLUGIN_ID, 'the module name is the plugin id')
  assert.deepEqual(snapshot.module.inject, ['slots'], 'the plugin injects the slots service')
  assert.deepEqual(snapshot.module.exports, ['apply', 'inject', 'name'], 'the module exposes name/inject/apply')
  assert.deepEqual(snapshot.module.requires, ['react'], 'the browser bundle only requires the shared React runtime')
})

await check('slot registrations match the pinned contract', () => {
  assert.deepEqual(snapshot.slots.injected, [
    'conversation.view',
    'main',
    'sidebar.panellist',
    'sidebar.right.pane.tab',
    'sidebar.right.pane.tab.title',
  ])
  assert.equal(snapshot.slots.registrations.length, 5, 'one registration per injected slot')

  const bySlot = new Map(snapshot.slots.registrations.map((entry) => [entry.slot, entry]))
  const conversation = bySlot.get('conversation.view')
  assert.deepEqual(conversation.fields, { id: 'hindsight-tuner', label: '记忆系统', order: 30 })
  assert.deepEqual(conversation.thunkFields, ['label'], 'conversation.view.label is a lazy thunk')
  assert.equal(conversation.component, 'function', 'conversation.view gets a component')

  const main = bySlot.get('main')
  assert.deepEqual(main.fields, { key: 'memory-system' }, 'main panel uses the memory-system key')
  assert.equal(main.component, 'function')

  const panellist = bySlot.get('sidebar.panellist')
  assert.deepEqual(panellist.fields, { id: 'memory-system', label: '记忆系统', order: 30 })
  assert.deepEqual(panellist.thunkFields, ['label'], 'sidebar.panellist.label is a lazy thunk')
  assert.equal(panellist.component, 'function')

  const paneTab = bySlot.get('sidebar.right.pane.tab')
  assert.deepEqual(paneTab.fields, { key: 'hindsight-tuner' })
  assert.equal(paneTab.component, 'function')

  const paneTabTitle = bySlot.get('sidebar.right.pane.tab.title')
  assert.deepEqual(paneTabTitle.fields, { key: 'hindsight-tuner' })
  assert.equal(paneTabTitle.component, 'function', 'the tab title slot gets a component, not a string')
})

await check('the right-sidebar tab registration matches the contract', () => {
  assert.ok(snapshot.sidebarRightTabs, 'ctx.sidebarRightTabs.register must be called')
  assert.equal(snapshot.sidebarRightTabs.id, 'hindsight-tuner')
  assert.equal(snapshot.sidebarRightTabs.kind, 'hindsight-tuner')
  assert.equal(snapshot.sidebarRightTabs.title, '记忆系统')
  assert.deepEqual(snapshot.sidebarRightTabs.guide, [{
    id: 'hindsight-tuner',
    order: 30,
    title: '记忆系统',
    description: '查看本地记忆系统的运行状态、注入预算与 consolidation 队列。',
  }])
  // resolveThunks walks descriptor keys in sorted order, so the thunk paths are
  // sorted too: `guide` is resolved before the tab-level `title`.
  assert.deepEqual(snapshot.sidebarRightTabs.thunkFields, ['guide[0].description', 'guide[0].title', 'title'])
})

await check('the plugin registers through ctx.effect and ctx.inject', () => {
  assert.deepEqual(snapshot.effectLabels, ['hindsight-tuner: left overview'])
  assert.deepEqual(snapshot.hostInjectDeps, [['sidebarRightTabs']], 'the sidebar tab is contributed via ctx.inject')
})

await check('host and client agree on the two same-origin routes', () => {
  const indexSource = readFileSync(INDEX_FILE, 'utf8')
  for (const name of ROUTE_NAMES) {
    assert.equal(
      snapshot.routes.host[name],
      ROUTES[name],
      `index.js must register path: '${ROUTES[name]}' exactly`,
    )
    assert.ok(indexSource.includes(`path: '${ROUTES[name]}'`), `index.js source contains path: '${ROUTES[name]}'`)
  }
  assert.deepEqual(snapshot.routes.client, {
    snapshot: 'api/hindsight-tuner/snapshot',
    page: 'api/hindsight-tuner/page',
  })
  assert.deepEqual(snapshot.routes.clientSameOrigin, ROUTES, 'relative fetch targets resolve to the registered paths')
})

await check('package.json declares the browser half contract', () => {
  assert.equal(snapshot.package.name, PLUGIN_ID)
  assert.deepEqual(snapshot.package.dshClientInject, EXPECTED_CLIENT_INJECT, 'the five client injection slots, in order')
  assert.equal(snapshot.package.dshClientPlatform, 'web')
  assert.equal(snapshot.package.dshBundlePatch, './cordis.patch.yml')
  assert.equal(snapshot.package.exportsClient, './lib/ui-client.js')
  assert.equal(snapshot.package.exportsRoot, './index.js')
})

await check('lib/local-api.js keeps its local-only policy', () => {
  assert.equal(snapshot.localApi.error, 'cloud API access is disabled by local-only policy')
  assert.equal(snapshot.localApi.loopback.length, LOOPBACK_TRUTH_TABLE.length)
  for (const entry of snapshot.localApi.loopback) {
    assert.equal(entry.actual, entry.allowed, `isLoopbackUrl(${JSON.stringify(entry.url)}) is ${entry.allowed}`)
  }
})

await check('verify-live static ui checks accept this checkout', () => {
  const result = staticUiChecks({ root: ROOT })
  assert.equal(result.ok, true, result.detail)
  assert.deepEqual(result.slots, EXPECTED_CLIENT_INJECT)
  assert.ok(result.detail.includes('__ModuleLoader__.load'))
  assert.ok(result.detail.includes(PLUGIN_ID))
})

await check('verify-live static ui checks report a missing client bundle', () => {
  const scratchDir = mkdtempSync(join(tmpdir(), 'hindsight-ui-contract-'))
  try {
    writeFileSync(join(scratchDir, 'package.json'), JSON.stringify({
      name: PLUGIN_ID,
      exports: { './client': './lib/ui-client.js' },
      dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui-sidebar'], platform: 'web' } },
    }))
    const result = staticUiChecks({ root: scratchDir })
    assert.equal(result.ok, false)
    assert.ok(result.problems.some((problem) => problem.includes('dsh.client.inject')), result.detail)
    assert.ok(result.problems.some((problem) => problem.includes('bundle missing')), result.detail)
  } finally {
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

await check('verify-live static ui checks name every missing bundle element', () => {
  const scratchDir = mkdtempSync(join(tmpdir(), 'hindsight-ui-contract-'))
  try {
    mkdirSync(join(scratchDir, 'lib'), { recursive: true })
    // A loader call is present, but the plugin id and both route literals are
    // not: each must be reported separately so a rename is easy to localize.
    writeFileSync(join(scratchDir, 'lib', 'ui-client.js'), "window.__ModuleLoader__.load({ id: 'other', factory: () => ({}) })\n")
    writeFileSync(join(scratchDir, 'package.json'), JSON.stringify({
      name: PLUGIN_ID,
      exports: { './client': './lib/ui-client.js' },
      dsh: { client: { inject: EXPECTED_CLIENT_INJECT, platform: 'web' } },
    }))
    const result = staticUiChecks({ root: scratchDir })
    assert.equal(result.ok, false)
    assert.equal(result.problems.length, 3, result.detail)
    assert.ok(result.problems.some((problem) => problem.includes('plugin id')), result.detail)
    assert.ok(result.problems.some((problem) => problem.includes(ROUTES.snapshot)), result.detail)
    assert.ok(result.problems.some((problem) => problem.includes(ROUTES.page)), result.detail)
  } finally {
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

await check('classifyUiProbeStatus maps probe statuses to the route contract', () => {
  for (const status of [200, 401, 403, 405]) {
    assert.equal(classifyUiProbeStatus(status), 'registered', `HTTP ${status} means the host half is loaded`)
  }
  assert.equal(classifyUiProbeStatus(404), 'missing', '404 is the only proof the route is not registered')
  assert.equal(classifyUiProbeStatus(500), 'unexpected')
})

await check('parseUiTarget prefers --ui-url over DSH_WEB_URL', () => {
  assert.deepEqual(parseUiTarget([], {}), { url: null, source: null })
  assert.deepEqual(parseUiTarget(['--ui-url', 'http://127.0.0.1:1'], { DSH_WEB_URL: 'http://127.0.0.1:2' }), {
    url: 'http://127.0.0.1:1',
    source: 'flag',
  })
  assert.deepEqual(parseUiTarget(['--ui-url=http://127.0.0.1:3'], {}), { url: 'http://127.0.0.1:3', source: 'flag' })
  assert.deepEqual(parseUiTarget([], { DSH_WEB_URL: ' http://127.0.0.1:4 ' }), { url: 'http://127.0.0.1:4', source: 'env' })
  assert.deepEqual(parseUiTarget(['--json'], { DSH_WEB_URL: 'http://127.0.0.1:5' }), { url: 'http://127.0.0.1:5', source: 'env' })
  assert.deepEqual(parseUiTarget(['--ui-url', '   '], {}), { url: null, source: null })
})

await check('probeUiRoutes classifies an unauthenticated mock host as registered', async () => {
  const server = createServer((req, res) => {
    const pathname = String(req.url ?? '').split('?')[0]
    if (pathname === ROUTES.snapshot || pathname === ROUTES.page) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"unauthorized"}')
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not found"}')
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const probe = await probeUiRoutes({ baseUrl, timeoutMs: 2000 })
    assert.equal(probe.state, 'registered', probe.detail)
    assert.match(probe.detail, /^host registered /)
    assert.deepEqual(probe.routes.map((entry) => entry.status), [401, 401])
    assert.deepEqual(probe.routes.map((entry) => entry.state), ['registered', 'registered'])
    // A URL that is not http(s) must refuse instead of probing.
    const rejected = await probeUiRoutes({ baseUrl: 'file:///etc/passwd', timeoutMs: 500 })
    assert.equal(rejected.state, 'error')
    assert.equal(rejected.routes.length, 0)
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
})

await check('probeUiRoutes reports 404 routes as missing', async () => {
  const server = createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not found"}')
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const probe = await probeUiRoutes({ baseUrl, timeoutMs: 2000 })
    assert.equal(probe.state, 'missing', probe.detail)
    assert.match(probe.detail, /route not registered — the host half is not loaded in the running DSH/)
    assert.deepEqual(probe.routes.map((entry) => entry.state), ['missing', 'missing'])
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
})

await check('probeUiRoutes classifies a refused connection as an error without throwing', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200)
    res.end()
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  await new Promise((resolveClose) => server.close(resolveClose))

  const probe = await probeUiRoutes({ baseUrl, timeoutMs: 1000 })
  assert.equal(probe.state, 'error', probe.detail)
  assert.match(probe.detail, /could not reach /)
  assert.deepEqual(probe.routes.map((entry) => entry.state), ['error', 'error'])
  for (const entry of probe.routes) {
    assert.equal(entry.status, null)
    assert.ok(typeof entry.error === 'string' && entry.error.length > 0, 'the connection error is reported')
  }
})

if (process.exitCode === 1) {
  console.error('contracts: FAILED (see the FAIL lines above)')
} else {
  console.log('contracts: all checks passed')
}

// Post-restart verification for the live machine.
//
// The plugin can only read files; it cannot see which configuration a running
// process loaded into memory. This script closes that gap from the outside:
// it resolves the effective config, asks the server it names for its health,
// asks for the bank this directory would use, and checks the journal for the
// signature of a process that predates the config (failures against a
// different origin).
//
//   node scripts/verify-live.mjs
//   node scripts/verify-live.mjs --json
//   node scripts/verify-live.mjs --ui-url http://127.0.0.1:3000
//
// Exit code 0 means every hard check passed. A not-yet-seeded bank is a note,
// not a failure: Hindsight creates it on the first real session.
//
// The `ui` check is static (no network): it asserts this checkout still declares
// the five `@deepseek-ai/dsh-*` browser injection slots and that the client
// bundle registers the same two same-origin routes the host half registers. The
// `ui-live` check is opt-in (--ui-url or DSH_WEB_URL) and probes those routes on
// a running web GUI without credentials: 200/401/403/405 proves the host half is
// loaded, 404 proves it is not.

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { readConfigFile, tunerState } from '../lib/config-file.js'
import {
  bankResolution,
  diagPath,
  effectiveConfig,
  effectiveServer,
  findIntegration,
  optedOut,
  projectName,
  summarizeActivity,
} from '../lib/diagnostics.js'
import { isLoopbackUrl, LOCAL_ONLY_ERROR } from '../lib/local-api.js'
import { summarizeTunerJournal } from '../lib/log.js'

const STALE_MS = 15 * 60_000

// Contract constants for the browser half. `REPO_ROOT` is derived from this
// file, never from process.cwd(), so the static check still inspects the
// checkout when the script is run against some other working directory.
const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const UI_PLUGIN_ID = '@jameryw/dsh-hindsight-tuner'
const UI_CLIENT_EXPORT = './client'
const UI_INJECT_PREFIX = '@deepseek-ai/dsh-'
const UI_INJECT_COUNT = 5
const UI_ROUTES = ['/api/hindsight-tuner/snapshot', '/api/hindsight-tuner/page']
const UI_PROBE_TIMEOUT_MS = 3000

const results = []
function check(name, status, detail) {
  results.push({ name, status, detail })
}
function pass(name, detail) {
  check(name, 'pass', detail)
}
function note(name, detail) {
  check(name, 'note', detail)
}
function fail(name, detail) {
  check(name, 'fail', detail)
}

function originOf(url) {
  try {
    return new URL(url).origin.toLowerCase()
  } catch {
    return String(url ?? '').replace(/\/+$/, '').toLowerCase()
  }
}

async function request(url, token, timeoutMs = 5000) {
  if (!isLoopbackUrl(url)) throw new Error(LOCAL_ONLY_ERROR)
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  let raw = ''
  try {
    raw = await response.text()
  } catch {
    // The status code is already enough to report.
  }
  return { status: response.status, body: raw.slice(0, 300), raw }
}

/** Whether a 200 `/pages/tree` payload describes an empty bank (`roots: []` or `pages: []`). */
function isEmptyPageTree(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return false
  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const lists = [parsed.roots, parsed.pages].filter(Array.isArray)
    return lists.length > 0 && lists.every((list) => list.length === 0)
  } catch {
    return false
  }
}

// --- browser-half reachability ---------------------------------------------
// v0.20.x moved the breakage risk into the five `@deepseek-ai/dsh-*` client
// injection points and the two same-origin routes the panel fetches. Neither
// failure is loud: an upstream slot rename only makes the panel disappear, and
// a host route that was never registered answers 404. These helpers assert the
// contract from the outside without a browser and without credentials.

/**
 * Classify one unauthenticated GET of a dashboard route.
 *
 * 404 is the only status that proves the route is absent. The web server's auth
 * layer answers 401/403 before routing, so those (and 2xx/3xx, and a handler's
 * 405) are evidence that the host half is loaded even though they do not prove
 * this exact route: an unauthenticated probe cannot see further.
 */
export function classifyUiProbeStatus(status) {
  if (status === 404) return 'missing'
  if ((status >= 200 && status < 400) || status === 401 || status === 403 || status === 405) return 'registered'
  return 'unexpected'
}

function probeErrorText(error) {
  const message = String(error?.message ?? error ?? 'unknown error')
  const cause = error?.cause
  const causeCode = cause?.code ?? cause?.errors?.find?.((entry) => entry?.code)?.code
  const detail = causeCode ?? cause?.message
  return detail && !message.includes(String(detail)) ? `${message} (${detail})` : message
}

/**
 * Static checks for the browser half of the plugin at `root`.
 *
 * Reads package.json (the five injection slots) and the exported client bundle
 * (the module-loader registration, plugin id and the two route literals the
 * panel fetches). No network and no DSH host needed.
 */
export function staticUiChecks({ root = REPO_ROOT } = {}) {
  const problems = []
  let pkg = null
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  } catch (error) {
    problems.push(`package.json unreadable: ${error.message}`)
    return { ok: false, problems, detail: `missing: ${problems.join('; ')}`, slots: [], bundle: null }
  }

  const slots = Array.isArray(pkg?.dsh?.client?.inject) ? pkg.dsh.client.inject : []
  const badSlots = slots.filter((slot) => typeof slot !== 'string' || !slot.startsWith(UI_INJECT_PREFIX))
  if (slots.length !== UI_INJECT_COUNT || badSlots.length > 0) {
    problems.push(
      `dsh.client.inject must list ${UI_INJECT_COUNT} ${UI_INJECT_PREFIX}* slots (found ${slots.length}${badSlots.length > 0 ? `, ${badSlots.length} not matching ${UI_INJECT_PREFIX}*` : ''})`,
    )
  }

  const bundleExport = pkg?.exports?.[UI_CLIENT_EXPORT]
  let bundleSource = null
  if (typeof bundleExport !== 'string' || bundleExport === '') {
    problems.push(`exports['${UI_CLIENT_EXPORT}'] does not name a client bundle`)
  } else if (!existsSync(join(root, bundleExport))) {
    problems.push(`exports['${UI_CLIENT_EXPORT}'] bundle missing: ${bundleExport}`)
  } else {
    try {
      bundleSource = readFileSync(join(root, bundleExport), 'utf8')
    } catch (error) {
      problems.push(`client bundle unreadable: ${error.message}`)
    }
  }

  if (bundleSource !== null) {
    if (!bundleSource.includes('__ModuleLoader__.load')) {
      problems.push('client bundle does not call __ModuleLoader__.load')
    }
    if (!bundleSource.includes(UI_PLUGIN_ID)) {
      problems.push(`client bundle does not declare the plugin id ${UI_PLUGIN_ID}`)
    }
    for (const route of UI_ROUTES) {
      // The panel fetches same-origin relative paths (`api/...`), which the
      // browser resolves to `/api/...`. Accept either spelling so a deliberate
      // change to an absolute path does not read as a missing route.
      if (!bundleSource.includes(route) && !bundleSource.includes(route.replace(/^\//, ''))) {
        problems.push(`client bundle does not fetch ${route}`)
      }
    }
  }

  const detail = problems.length === 0
    ? `client bundle ${bundleExport} declares ${slots.length} ${UI_INJECT_PREFIX}* slot(s), __ModuleLoader__.load, ${UI_PLUGIN_ID} and both routes (${UI_ROUTES.join(', ')})`
    : `missing: ${problems.join('; ')}`
  return { ok: problems.length === 0, problems, detail, slots, bundle: typeof bundleExport === 'string' ? bundleExport : null }
}

/**
 * Probe the two dashboard routes on a running web GUI without credentials.
 * Connection failures and timeouts are classified, never thrown.
 */
export async function probeUiRoutes({ baseUrl, timeoutMs = UI_PROBE_TIMEOUT_MS } = {}) {
  const raw = String(baseUrl ?? '').trim()
  let parsed = null
  try {
    parsed = new URL(raw)
  } catch {
    parsed = null
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return { baseUrl: raw, state: 'error', routes: [], detail: `ui url must be an http(s) URL: ${raw || '(empty)'}` }
  }

  const origin = raw.replace(/\/+$/, '')
  const routes = []
  for (const route of UI_ROUTES) {
    const url = `${origin}${route}`
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        // The probe must never send the API token, cookies or a profile secret
        // to the web GUI: it only asks whether the route is mounted.
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
      })
      const status = response.status
      try {
        await response.text()
      } catch {
        // The status alone classifies the route.
      }
      routes.push({ route, url, status, state: classifyUiProbeStatus(status) })
    } catch (error) {
      routes.push({ route, url, status: null, state: 'error', error: probeErrorText(error) })
    }
  }

  const missing = routes.filter((entry) => entry.state === 'missing')
  const errored = routes.filter((entry) => entry.state === 'error')
  const unexpected = routes.filter((entry) => entry.state === 'unexpected')
  let state = 'registered'
  if (missing.length > 0) state = 'missing'
  else if (errored.length > 0) state = 'error'
  else if (unexpected.length > 0) state = 'unexpected'

  const observed = routes
    .map((entry) => `${entry.route} -> ${entry.status === null ? entry.error : `HTTP ${entry.status}`}`)
    .join(', ')
  let detail
  if (state === 'registered') {
    detail = `host registered ${origin} (unauthenticated probe: ${observed})`
  } else if (state === 'missing') {
    detail = `route not registered — the host half is not loaded in the running DSH (${observed})`
  } else if (state === 'error') {
    detail = `could not reach ${origin}: ${errored.map((entry) => `${entry.route}: ${entry.error}`).join('; ')}`
  } else {
    detail = `unexpected probe response from ${origin} (${observed})`
  }
  return { baseUrl: origin, state, routes, detail }
}

/**
 * Resolve the optional live UI target: `--ui-url <url>` / `--ui-url=<url>`
 * wins over the `DSH_WEB_URL` environment variable.
 */
export function parseUiTarget(argv = process.argv.slice(2), env = process.env) {
  let flagUrl = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--ui-url') {
      flagUrl = typeof argv[index + 1] === 'string' ? argv[index + 1] : ''
      index += 1
    } else if (arg.startsWith('--ui-url=')) {
      flagUrl = arg.slice('--ui-url='.length)
    }
  }
  const trimmedFlag = typeof flagUrl === 'string' ? flagUrl.trim() : ''
  if (trimmedFlag) return { url: trimmedFlag, source: 'flag' }
  const envUrl = String(env?.DSH_WEB_URL ?? '').trim()
  if (envUrl) return { url: envUrl, source: 'env' }
  return { url: null, source: null }
}

/**
 * Inspect whether the running DSH profile actually installs this checkout.
 *
 * A link: dependency can silently point at another checkout (or a copied
 * package) while the repo tests stay green. This pure-ish inspector reads the
 * profile package.json/node_modules and compares the real path and version with
 * the checkout. It returns `{status:'pass'|'note'|'fail', detail}`; a missing
 * profile is a note (the plugin can run from a profile that is not on disk).
 *
 * @param {{repoRoot?: string, env?: object}} [options]
 */
export function inspectLocalInstall({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const home = env.DSH_HOME || join(homedir(), '.dsh')
  const profileName = env.DSH_PROFILE || 'desktop'
  const profileDir = env.DSH_PROFILE_DIR || join(home, 'profiles', profileName)
  const manifestPath = join(profileDir, 'package.json')
  const pluginName = '@jameryw/dsh-hindsight-tuner'
  let expectedVersion
  try {
    expectedVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version
  } catch (error) {
    return { status: 'fail', detail: `checkout package.json is not readable at ${repoRoot}: ${error.message}` }
  }
  if (!existsSync(manifestPath)) {
    return {
      status: 'note',
      detail: `no DSH profile at ${profileDir} — install the plugin there to verify a local installation`,
    }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { status: 'fail', detail: `${manifestPath} is not valid JSON: ${error.message}` }
  }
  const dep = manifest.dependencies && manifest.dependencies[pluginName]
  if (typeof dep !== 'string' || dep.trim() === '') {
    // The running profile may intentionally not include this plugin (another
    // profile/checkout can load it). Only a declared-but-broken install fails.
    return {
      status: 'note',
      detail: `${profileDir} does not declare ${pluginName}; no local installation to verify`,
    }
  }
  const installedDir = join(profileDir, 'node_modules', ...pluginName.split('/'))
  if (!existsSync(installedDir)) {
    return { status: 'fail', detail: `${installedDir} is missing; run the profile package install` }
  }
  let installedManifest
  try {
    installedManifest = JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8'))
  } catch (error) {
    return { status: 'fail', detail: `${installedDir}/package.json is not readable JSON: ${error.message}` }
  }
  let realRepo
  let realInstalled
  try {
    realRepo = realpathSync(repoRoot)
    realInstalled = realpathSync(installedDir)
  } catch (error) {
    return { status: 'fail', detail: `could not resolve install paths: ${error.message}` }
  }
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const bundled = bundles.includes(pluginName)
  const sameCheckout = process.platform === 'win32'
    ? realInstalled.toLowerCase() === realRepo.toLowerCase()
    : realInstalled === realRepo
  if (!sameCheckout) {
    return {
      status: 'fail',
      detail: `${profileDir} resolves ${pluginName} to ${realInstalled}, not this checkout ${realRepo}`,
    }
  }
  if (installedManifest.version !== expectedVersion) {
    return {
      status: 'fail',
      detail: `${pluginName} installed v${installedManifest.version} but this checkout is v${expectedVersion}; reinstall the link`,
    }
  }
  if (!bundled) {
    return {
      status: 'fail',
      detail: `${profileDir} installs ${pluginName} but does not list it in dsh.profile.bundles`,
    }
  }
  return {
    status: 'pass',
    detail:
      `${profileDir} · ${pluginName} ${dep.trim()} -> this checkout · ` +
      `v${expectedVersion} · listed in dsh.profile.bundles`,
  }
}

function verifyLocalInstall() {
  const result = inspectLocalInstall()
  check('install', result.status, result.detail)
}

async function main() {
  const json = process.argv.includes('--json')
  const cwd = process.cwd()
  const project = projectName(cwd)
  const repo = project.name
  const integration = findIntegration()
  const lane = integration.installed && integration.enabled !== false ? 'external' : 'builtin'

  // Browser-half checks run before the Hindsight config checks so the static
  // one always appears, even on a machine with no Hindsight config at all.
  const ui = staticUiChecks({ root: REPO_ROOT })
  check('ui', ui.ok ? 'pass' : 'fail', ui.detail)
  const uiTarget = parseUiTarget()
  if (!uiTarget.url) {
    note('ui-live', 'not probed — pass --ui-url <http://127.0.0.1:port> or set DSH_WEB_URL to verify the dashboard routes are registered in the running DSH')
  } else {
    const probe = await probeUiRoutes({ baseUrl: uiTarget.url, timeoutMs: UI_PROBE_TIMEOUT_MS })
    if (probe.state === 'registered') pass('ui-live', probe.detail)
    else fail('ui-live', probe.detail)
  }

  verifyLocalInstall()

  let config = null
  const read = readConfigFile()
  const hasEnvServer = Boolean(process.env.HINDSIGHT_API_URL || process.env.HINDSIGHT_SERVER_MODE || process.env.HINDSIGHT_API_PORT)
  if (read.kind === 'ok') {
    config = read.config
    pass('config', `${read.path} present`)
  } else if (read.kind === 'missing') {
    if (hasEnvServer) {
      config = {}
      note('config', `${read.path} not present; using environment configuration`)
    } else if (lane === 'builtin') {
      config = {}
      note('config', `${read.path} not present; built-in standalone lane uses default daemon settings (run /hindsight init or /hindsight tune to persist)`)
    } else {
      fail('config', `${read.path} does not exist; the integration has nothing to read (run /hindsight tune to create it)`)
    }
  } else {
    fail('config', `${read.path} is ${read.kind}: ${read.error}`)
  }

  if (config) {
    const baseLayers = effectiveConfig(config, { cwd })
    let resolution = null
    try {
      resolution = bankResolution(baseLayers.config, repo, cwd)
    } catch (error) {
      fail('bank', `could not resolve the bank: ${error.message}`)
    }
    const layers = effectiveConfig(config, { cwd, bank: resolution?.base ?? resolution?.bank })
    const effective = layers.config
    const server = effectiveServer(effective, {}, { tokenSource: layers.tokenSource })
    const isOptedOut = optedOut(effective, cwd)
    const disabled = server.disabled || isOptedOut
    const expectedOrigin = originOf(server.apiUrl)
    check(
      'server',
      disabled ? 'fail' : 'pass',
      `mode ${server.mode} · ${server.apiUrl}${server.disabled ? ' · disabled in config' : isOptedOut ? ' · optInOnly excludes this directory' : ''}`,
    )

    if (!disabled) {
      let bankStatus = null
      let bankEmpty = false
      let bankFailed = false

      try {
        const health = await request(`${server.apiUrl.replace(/\/+$/, '')}/health`, server.token)
        if (health.status === 200) pass('health', `${server.apiUrl}/health -> 200`)
        else fail('health', `${server.apiUrl}/health -> ${health.status} ${health.body}`)
      } catch (error) {
        fail('health', `${server.apiUrl}/health unreachable: ${error.message}`)
      }

      if (resolution) {
        const bank = resolution.bank
        const baseBankUrl = `${server.apiUrl.replace(/\/+$/, '')}/v1/default/banks/${encodeURIComponent(bank)}`
        try {
          let tree = await request(`${baseBankUrl}/pages/tree`, server.token)
          if (tree.status === 404 && /"detail"\s*:\s*"Not Found"/i.test(tree.raw)) {
            const legacy = await request(`${baseBankUrl}/knowledge-base/tree`, server.token)
            if (legacy.status !== 404 || !/"detail"\s*:\s*"Not Found"/i.test(legacy.raw)) tree = legacy
          }
          bankStatus = tree.status
          if (tree.status === 200) {
            // A reachable bank can still be empty: the daemon creates the bank on
            // the first probe and only sessions that retain memories fill it. An
            // empty tree is reported as a note, not "seeded", so a machine that
            // has never memorised anything is not mistaken for a working memory.
            if (isEmptyPageTree(tree.raw)) {
              bankEmpty = true
              note('bank', `${bank} (${resolution.source}) exists but has no pages yet — sessions will fill it as they retain memory`)
            } else {
              pass('bank', `${bank} (${resolution.source}) is seeded`)
            }
          } else if (tree.status === 404) {
            note('bank', `${bank} (${resolution.source}) is not seeded yet — run one DSH session, then re-run this script`)
          } else {
            bankFailed = true
            fail('bank', `${bank} -> ${tree.status} ${tree.body}`)
          }
        } catch (error) {
          bankFailed = true
          fail('bank', `${bank} unreachable: ${error.message}`)
        }
      } else {
        bankFailed = true
      }

      let tuner = null
      let tunerReadError = null
      // Bank-filtered on purpose. Eval runs apply this plugin in-process and used
      // to write their `activated`/`inject_*`/`builtin_*` rows into this same
      // live journal; those rows made the governed check below pass on test
      // traffic alone. summarizeTunerJournal({ bank }) keeps this repository's
      // rows plus the bankless per-turn governor events, and drops rows from
      // other banks and `session: "eval-*"` fixtures. When the bank cannot be
      // resolved, the bank check has already failed — pass no filter rather than
      // silently reporting on some other bank's activity.
      const journalBank = resolution?.bank ?? null
      try {
        tuner = summarizeTunerJournal({ windowHours: 24, bank: journalBank })
      } catch (error) {
        tunerReadError = error
      }

      let injected = 0
      let lastInjectAt = Number.NaN
      try {
        const activity = summarizeActivity({ expectedOrigin, harness: 'dsh' })
        const seen = activity.lastFailure?.endpoint ?? activity.lastEndpoint
        const newest = Date.parse(activity.lastFailure?.ts ?? '')
        // A newer success only proves recovery when it records the configured
        // origin. A missing endpoint is not proof: it may be an old process's
        // success against the previous server.
        const successOnExpectedOrigin = (ts, endpoint) => {
          const at = Date.parse(ts ?? '')
          if (!Number.isFinite(at) || !Number.isFinite(newest) || at <= newest) return -Infinity
          if (typeof endpoint !== 'string' || !endpoint.trim()) return -Infinity
          if (originOf(endpoint) !== expectedOrigin) return -Infinity
          return at
        }
        const succeeded = Math.max(
          successOnExpectedOrigin(activity.lastSuccess?.ts, activity.lastSuccess?.endpoint),
          successOnExpectedOrigin(
            tuner?.builtin?.lastSuccess?.ts,
            tuner?.builtin?.lastSuccess?.endpoint,
          ),
        )
        // lastSuccess counts only server-confirmed work (pages/retain/reflect/recall).
        // A local injection is not recovery: a process still on the old config
        // fails its fetch and then injects its static guide within milliseconds.
        const recovered = Number.isFinite(succeeded)
        const daemonStarted = Date.parse(activity.lastDaemonStart?.ts ?? '')
        const restartedAfterFailure = Number.isFinite(daemonStarted) && Number.isFinite(newest) && daemonStarted > newest
        const seenOrigin = seen ? originOf(seen) : null
        if (seenOrigin && seenOrigin !== expectedOrigin && !recovered) {
          const recent = Number.isFinite(newest) && Date.now() - newest <= STALE_MS
          if (recent) {
            fail(
              'stale',
              `the newest journal failure targets ${seenOrigin} but the config points at ${expectedOrigin}: the running process loaded the old config (restart DSH). ${activity.foreignFailures} failures to another server in the window.`,
            )
          } else {
            note('stale', `${activity.foreignFailures} historical failures to another server, none in the last 15 minutes`)
          }
        } else if (activity.foreignFailures > 0) {
          note(
            'stale',
            recovered
              ? `newer DSH success recorded after earlier failures to another server (${activity.foreignFailures} in window)`
              : `${activity.foreignFailures} historical failures to another server; newest failure matches the configured server`,
          )
        } else {
          pass('stale', 'no failures against a different server in the journal window')
        }

        const recent = activity.recent ?? {}
        const extInjected = recent.inject_ok ?? 0
        const builtinInjected = tuner?.builtin?.injected ?? 0
        injected = extInjected + builtinInjected
        const extInjectAt = activity.lastInject?.ts ? Date.parse(activity.lastInject.ts) : Number.NaN
        const builtinInjectAt = tuner?.builtin?.lastInject?.ts ? Date.parse(tuner.builtin.lastInject.ts) : Number.NaN
        lastInjectAt = Math.max(
          Number.isFinite(extInjectAt) ? extInjectAt : -Infinity,
          Number.isFinite(builtinInjectAt) ? builtinInjectAt : -Infinity,
        )
        if (!Number.isFinite(lastInjectAt) || lastInjectAt === -Infinity) lastInjectAt = Number.NaN
        const realRecallOk = (recent.pages_ok ?? 0) + (recent.reflect_ok ?? 0) + (recent.recall_ok ?? 0) + (recent.inject_pages ?? 0)
          + (tuner?.builtin?.pagesOk ?? 0) + (tuner?.builtin?.recallOk ?? 0) + (tuner?.builtin?.reflectOk ?? 0)
        const recallFailures = (recent.pages_failed ?? 0) + (recent.reflect_failed ?? 0) + (recent.recall_failed ?? 0)
          + (activity.authFailures ?? 0) + (tuner?.builtin?.errors ?? 0)
        const onlyStaticGuide = extInjected > 0 && builtinInjected === 0 && (
          bankStatus === 401
          || bankStatus === 403
          || (realRecallOk === 0 && (recallFailures > 0 || bankFailed))
        )
        // An unseeded or empty bank is the documented cold state (see "Verifying
        // a restart" in the README): the integration injects its static guide, so
        // there is no project memory yet and recall is reported as a NOTE. A
        // 401/403 is never explained that way — that is a token/config problem
        // and stays a failure.
        const unseeded = (bankStatus === 404 || bankEmpty) && realRecallOk === 0 && (activity.authFailures ?? 0) === 0

        if (injected > 0) {
          if (unseeded) {
            const stateText = bankStatus === 404 ? 'bank is not seeded yet' : 'bank has no pages yet'
            note('recall', `${injected} inject_ok event(s) recorded, but ${stateText} (static guide only) · ${diagPath()}`)
          } else if (onlyStaticGuide) {
            if (restartedAfterFailure) {
              note('recall', `${injected} inject_ok event(s) predate a daemon restart — no DSH turn has run since; start one session to confirm live recall · ${diagPath()}`)
            } else {
              fail('recall', `${injected} inject_ok event(s) in journal, but server recall/pages failed (static tool guide only, no project memory) · ${diagPath()}`)
            }
          } else if (builtinInjected > 0 && extInjected === 0) {
            pass('recall', `${builtinInjected} successful built-in recall(s) in the window · ${tuner.path}`)
          } else {
            pass('recall', `${injected} successful recall(s) from the DSH harness in the window · ${diagPath()}`)
          }
        } else {
          const logHint = !activity.exists && tuner?.path ? tuner.path : diagPath()
          note('recall', `no successful recall from the DSH harness yet in the window · ${logHint} (start a session first)`)
        }
      } catch (error) {
        fail('journal', `could not read ${diagPath()}: ${error.message}`)
      }

      try {
        if (tunerReadError) throw tunerReadError
        const state = tunerState()
        // Journal evidence that the injection hook ran end-to-end for this bank:
        // tier selections, budget caps, repeat/delta skips, re-entries and
        // budgeted views. Bankless governor events still count (they are per-turn
        // hook output); other banks' rows and `eval-*` test sessions do not,
        // because `tuner` comes from the bank-filtered summary above.
        const governed = tuner.tierSelected + tuner.capped + tuner.skipped + tuner.deltas + tuner.reentered + tuner.viewed
        // state.json only proves a tuner profile exists; it can be edited or
        // written by an earlier session, so it must not stand in for tune
        // activity inside the journal window (that masked "auto-tune never ran").
        const tuneRan = tuner.tuneApplied > 0 || tuner.tuneRequested > 0 || tuner.tuneSkipped > 0
        const activatedAt = tuner.lastActivated?.ts ? Date.parse(tuner.lastActivated.ts) : Number.NaN
        const injectSinceActivated = injected > 0 && (!Number.isFinite(activatedAt) || (Number.isFinite(lastInjectAt) && lastInjectAt >= activatedAt))
        const expectsTierEvents = tuner.lastActivated?.cap !== 0
          && (tuner.lastActivated?.budgetPolicy === 'adaptive' || tuner.lastActivated?.budgetPolicy === 'scenario')

        if (tuner.tuneErrorActive) {
          fail('tuner', `auto-tune failed (${tuner.tuneFailed}x): ${tuner.lastTuneError ?? 'unknown error'} · ${tuner.path}`)
        } else if (!tuner.exists && !state.exists) {
          note('tuner', `no tuner state or journal yet · ${tuner.path} (open a DSH session with dsh-hindsight-tuner enabled)`)
        } else if (tuner.activated > 0 && tuner.lastActivated?.autoTune === true && !tuneRan && injectSinceActivated) {
          const stateNote = state.exists
            ? `only ${state.path} exists, no tune events`
            : `no ${state.path}`
          fail('tuner', `plugin activated with autoTune=true, but auto-tune never ran (${injected} DSH inject_ok, 0 tune events, ${stateNote})`)
        } else if (tuner.activated > 0 && expectsTierEvents && injectSinceActivated && governed === 0) {
          fail('tuner', `plugin activated (budgetPolicy=${tuner.lastActivated.budgetPolicy}), DSH injected after activation, but 0 governed events reached tuner (hook order or lifecycle mismatch)`)
        } else if (governed > 0 || tuneRan) {
          const parts = []
          if (governed > 0) parts.push(`${governed} governed event(s) (${tuner.tierSelected} tiered · ${tuner.capped} capped · ${tuner.skipped} skipped)`)
          else if (tuner.activated > 0) parts.push(`activated (${tuner.activated}x)`)
          if (state.exists) parts.push(`state.json (${state.applied.length} applied)`)
          else if (tuner.tuneApplied > 0 || tuner.tuneRequested > 0) parts.push(`${tuner.tuneApplied + tuner.tuneRequested} tune run(s)`)
          pass('tuner', `${parts.join(' · ')} · ${tuner.path}`)
        } else {
          note('tuner', `activated (${tuner.activated}x), waiting for first DSH session or injection · ${tuner.path}`)
        }
      } catch (error) {
        fail('tuner', `could not read tuner state: ${error.message}`)
      }
    } else if (isOptedOut) {
      note('opt-in', 'this directory is opted out of memory; the integration will not inject here')
    }
  }

  const failed = results.filter((result) => result.status === 'fail')
  if (json) {
    console.log(JSON.stringify({ cwd, repo, lane, passed: failed.length === 0, results }, null, 2))
  } else {
    const mark = { pass: 'PASS', note: 'NOTE', fail: 'FAIL' }
    for (const result of results) console.log(`${mark[result.status].padEnd(5)} ${result.name.padEnd(8)} ${result.detail}`)
    console.log(`${failed.length === 0 ? 'verify: all checks passed' : `verify: ${failed.length} check(s) failed`}`)
  }
  process.exitCode = failed.length === 0 ? 0 : 1
}

// Exported helpers above are imported by test/contracts.mjs; only a direct
// `node scripts/verify-live.mjs` invocation may perform live checks.
const invokedDirectly = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] ?? '').href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`verify: ${error.message}`)
    process.exitCode = 1
  })
}

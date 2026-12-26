import { closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { tunerDir } from './config-file.js'
import { isLoopbackUrl, LOCAL_ONLY_ERROR } from './local-api.js'

const DEFAULT_API_PORT = 9077
const TAIL_BUDGET = 8 * 1024 * 1024
const CORDIS_ISOLATE_REALM_MIN = '4.1.0'

/**
 * Environment variables the Hindsight integration honours. Keeping the list
 * here lets the tuner show the value that will actually be used instead of the
 * file value it happens to find.
 */
export const ENV_KEYS = {
  serverMode: 'HINDSIGHT_SERVER_MODE',
  apiUrl: 'HINDSIGHT_API_URL',
  apiToken: 'HINDSIGHT_API_TOKEN',
  apiPort: 'HINDSIGHT_API_PORT',
  daemonIdleTimeout: 'HINDSIGHT_DAEMON_IDLE_TIMEOUT',
  embedVersion: 'HINDSIGHT_EMBED_VERSION',
  embedPackagePath: 'HINDSIGHT_EMBED_PACKAGE_PATH',
  daemonProfile: 'HINDSIGHT_DAEMON_PROFILE',
  bankId: 'HINDSIGHT_BANK_ID',
  dynamicBankId: 'HINDSIGHT_DYNAMIC_BANK_ID',
  bankIdTemplate: 'HINDSIGHT_BANK_ID_TEMPLATE',
  resolveWorktrees: 'HINDSIGHT_RESOLVE_WORKTREES',
  optInOnly: 'HINDSIGHT_OPT_IN_ONLY',
  optInPaths: 'HINDSIGHT_OPT_IN_PATHS',
  harness: 'HINDSIGHT_HARNESS',
  disabled: 'HINDSIGHT_DISABLED',
  retainSessions: 'HINDSIGHT_RETAIN_SESSIONS',
  maxParallelRetains: 'HINDSIGHT_MAX_PARALLEL_RETAINS',
  reflectTimeoutMs: 'HINDSIGHT_REFLECT_TIMEOUT_MS',
  reflectToolTimeoutMs: 'HINDSIGHT_REFLECT_TOOL_TIMEOUT_MS',
  // Read by the tuner itself rather than by the integration: recall is a heavier
  // read than a page lookup, so its deadlines are configurable separately.
  recallTimeoutMs: 'HINDSIGHT_RECALL_TIMEOUT_MS',
  recallToolTimeoutMs: 'HINDSIGHT_RECALL_TOOL_TIMEOUT_MS',
  injectTimeoutMs: 'HINDSIGHT_INJECT_TIMEOUT_MS',
  reflectBudget: 'HINDSIGHT_REFLECT_BUDGET',
  autoInject: 'HINDSIGHT_AUTO_INJECT',
  pageSearchLimit: 'HINDSIGHT_PAGE_SEARCH_LIMIT',
  toolGuideExtra: 'HINDSIGHT_TOOL_GUIDE_EXTRA',
  autoReflect: 'HINDSIGHT_AUTO_REFLECT',
  pageRefreshEveryTurns: 'HINDSIGHT_PAGE_REFRESH_EVERY_TURNS',
  pageTriggerType: 'HINDSIGHT_PAGE_TRIGGER_TYPE',
  pageTriggerCron: 'HINDSIGHT_PAGE_TRIGGER_CRON',
  autoSeed: 'HINDSIGHT_AUTO_SEED',
  seedLimit: 'HINDSIGHT_SEED_LIMIT',
  codebaseSurvey: 'HINDSIGHT_CODEBASE_SURVEY',
  surveyModel: 'HINDSIGHT_SURVEY_MODEL',
  surveyBudgetUsd: 'HINDSIGHT_SURVEY_BUDGET_USD',
  surveyRefreshCommits: 'HINDSIGHT_SURVEY_REFRESH_COMMITS',
  logLevel: 'HINDSIGHT_LOG_LEVEL',
  autoUpdate: 'HINDSIGHT_AUTO_UPDATE',
  gitIngest: 'HINDSIGHT_GIT_INGEST',
  // Scalar modes only; an explicit scope list is file-only upstream.
  observationScopes: 'HINDSIGHT_OBSERVATION_SCOPES',
  retainTags: 'HINDSIGHT_RETAIN_TAGS',
  manageBankConfig: 'HINDSIGHT_MANAGE_BANK_CONFIG',
  retainExtractionMode: 'HINDSIGHT_RETAIN_EXTRACTION_MODE',
}

const ENV_KEYS_ENTRIES = Object.entries(ENV_KEYS)
const NESTED_MERGE_KEYS = ['banks', 'paths']

function layerOverridesApiToken(layer) {
  return Boolean(
    layer && typeof layer === 'object'
    && Object.prototype.hasOwnProperty.call(layer, 'apiToken')
    && layer.apiToken !== undefined,
  )
}

const NUMERIC_KEYS = new Set([
  'pageSearchLimit', 'injectTimeoutMs', 'apiPort', 'seedLimit', 'daemonIdleTimeout',
  'reflectTimeoutMs', 'reflectToolTimeoutMs', 'recallTimeoutMs', 'recallToolTimeoutMs',
  'maxParallelRetains', 'pageRefreshEveryTurns',
  'surveyBudgetUsd', 'surveyRefreshCommits',
])
const BOOLEAN_KEYS = new Set([
  'dynamicBankId', 'disabled', 'autoSeed', 'resolveWorktrees', 'optInOnly',
  'retainSessions', 'autoReflect', 'codebaseSurvey', 'autoUpdate', 'manageBankConfig',
])
const LIST_KEYS = new Set(['optInPaths', 'retainTags'])

/**
 * One environment variable as the upstream loader reads it: a blank value is
 * ignored, a boolean is only true for `1`/`true`/`yes`/`on` (anything else,
 * including a typo, is false), a non-numeric number is dropped, and an empty
 * list is not a list. Reporting the coerced value keeps `status` from claiming
 * an override the integration silently discarded.
 */
function coerce(key, value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  if (NUMERIC_KEYS.has(key)) {
    const number = Number(value)
    return Number.isFinite(number) ? number : undefined
  }
  if (BOOLEAN_KEYS.has(key)) {
    if (typeof value === 'boolean') return value
    return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase())
  }
  if (LIST_KEYS.has(key)) {
    if (Array.isArray(value)) return value
    const items = String(value).split(',').map((item) => item.trim()).filter(Boolean)
    return items.length > 0 ? items : undefined
  }
  return value
}

/**
 * One layer over another, exactly as the upstream loader merges raw config
 * (`mergeRaw`): every key is replaced, and only `banks` and `paths` are merged
 * one level deep. Everything else — `recallOptions` included — is replaced
 * wholesale, so a per-harness `recallOptions` drops the file's copy instead of
 * blending it.
 */
function mergeLayer(base, layer) {
  const merged = { ...base }
  if (!layer || typeof layer !== 'object') return merged
  for (const [key, value] of Object.entries(layer)) {
    if (key === 'harnesses') continue
    merged[key] = value
  }
  for (const key of NESTED_MERGE_KEYS) {
    const next = layer[key]
    if (!next || typeof next !== 'object' || Array.isArray(next)) continue
    const prev = base?.[key]
    merged[key] = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...prev, ...next } : { ...next }
  }
  return merged
}

/**
 * Keys a `paths`/`banks` section may not override: the integration strips them
 * before applying a section, because they decide which section applies at all —
 * a section may rename the bank with `bank`, but not change which bank is
 * derived in the first place.
 */
const SECTION_EXCLUDED = new Set([
  'bank', 'banks', 'paths', 'optInOnly', 'optInPaths', 'mapPathToBank',
  'dynamicBankId', 'resolveWorktrees', 'harness', 'bankId', 'bankIdTemplate',
])

const gitInfoCache = new Map()
const PROJECT_TTL_MS = 5000
const GIT_CACHE_SIZE = 32

function parseGitDirPointer(filePath, baseDir) {
  try {
    const text = readFileSync(filePath, 'utf8')
    const match = /^gitdir:\s*(.+)$/im.exec(text)
    if (!match) return null
    return canonicalPath(resolve(baseDir, match[1].trim()))
  } catch {
    return null
  }
}

/**
 * Resolve the git common dir purely on disk for ordinary working trees and
 * linked worktrees, avoiding synchronous `git` subprocess spawns on hot paths.
 * Returns `{ resolved: true, common }` when resolved on disk (including clean
 * non-git directories walking all the way to root with `common: null`), or
 * `{ resolved: false, common: null }` for bare repositories, git env overrides,
 * parse failures, or ultra-deep paths so the caller can fall back to `git rev-parse`.
 */
function resolveCommonGitDirFs(startDir) {
  if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR || process.env.GIT_CEILING_DIRECTORIES) {
    return { resolved: false, common: null }
  }
  let current = startDir
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = join(current, '.git')
    let info = null
    try {
      info = lstatSync(dotGit)
    } catch {
      info = null
    }
    if (info) {
      let gitDir = null
      try {
        const target = info.isSymbolicLink() ? statSync(dotGit) : info
        if (target.isDirectory()) gitDir = canonicalPath(dotGit)
        else if (target.isFile()) gitDir = parseGitDirPointer(dotGit, current)
      } catch {
        return { resolved: false, common: null }
      }
      if (!gitDir) return { resolved: false, common: null }
      try {
        const commondirFile = join(gitDir, 'commondir')
        if (existsSync(commondirFile)) {
          const relCommon = readFileSync(commondirFile, 'utf8').trim()
          if (relCommon) return { resolved: true, common: canonicalPath(resolve(gitDir, relCommon)) }
        }
      } catch {
        // Ignore unreadable commondir and use gitDir directly.
      }
      return { resolved: true, common: gitDir }
    }
    if (existsSync(join(current, 'HEAD')) && existsSync(join(current, 'objects'))) {
      return { resolved: false, common: null }
    }
    const parent = dirname(current)
    if (parent === current) return { resolved: true, common: null }
    current = parent
  }
  return { resolved: false, common: null }
}

function resolveCommonGitDirCli(directory) {
  if (!existsSync(directory)) return null
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return common ? (isAbsolute(common) ? common : resolve(directory, common)) : null
  } catch {
    return null
  }
}

function resolveGitInfo(directory) {
  const resolved = resolve(directory)
  const hit = gitInfoCache.get(resolved)
  const now = Date.now()
  if (hit && now - hit.at < PROJECT_TTL_MS) return hit.value

  const canonical = canonicalPath(resolved)
  const fsResult = resolveCommonGitDirFs(canonical)
  const common = fsResult.resolved ? fsResult.common : resolveCommonGitDirCli(canonical)
  let root = null
  let project = { name: basename(resolved) || 'misc', source: 'directory' }
  if (common) {
    const absolute = isAbsolute(common) ? common : resolve(canonical, common)
    const leaf = basename(absolute)
    root = canonicalPath(leaf === '.git' ? dirname(absolute) : absolute)
    const name = leaf === '.git' ? basename(dirname(absolute)) : leaf.endsWith('.git') ? leaf.slice(0, -4) : leaf
    if (name) project = { name, source: 'git' }
  }

  const value = { root, project }
  gitInfoCache.set(resolved, { at: now, value })
  if (gitInfoCache.size > GIT_CACHE_SIZE) gitInfoCache.delete(gitInfoCache.keys().next().value)
  return value
}

/**
 * The main project root for `directory`: a linked worktree resolves to its main
 * checkout through `--git-common-dir` (or `.git/commondir`), and a bare
 * repository is its own root. `null` means "not a git work tree", which is not
 * an error — the integration simply has one lookup directory then.
 */
function mainProjectRoot(directory) {
  return resolveGitInfo(directory).root
}

/**
 * The directories the integration matches `paths`, `mapPathToBank` and
 * `optInPaths` against: the working directory, then the main worktree root when
 * `resolveWorktrees` is on (the default). A section keyed by the repository root
 * therefore applies while working in a linked worktree.
 */
function lookupDirectories(config, cwd) {
  const target = canonicalPath(cwd ?? '.')
  const directories = [target]
  if ((config?.resolveWorktrees ?? true) !== false) {
    const root = mainProjectRoot(target)
    if (root && normalizePath(root) !== normalizePath(target)) directories.push(root)
  }
  return directories
}

/**
 * The first directory with a hit, mirroring the upstream
 * `lookupDirectories(...).map(mapLookup).find(...)`; within one directory the
 * longest configured prefix wins. Both sides are canonicalized first, so a key
 * written as `/var/folders/…` still matches the `/private/var/…` path git
 * reports, and the same holds for a Windows short-name temp dir.
 */
function firstMapHit(map, directories, accept) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null
  for (const directory of directories) {
    const target = normalizePath(canonicalPath(directory))
    let best = null
    for (const [key, value] of Object.entries(map)) {
      if (!accept(value)) continue
      const rawKey = resolvePathKey(key)
      if (!rawKey) continue
      const prefix = normalizePath(canonicalPath(rawKey))
      if (target === prefix || target.startsWith(`${prefix}/`)) {
        if (!best || prefix.length > best.prefix.length) best = { prefix, key, value }
      }
    }
    if (best) return best
  }
  return null
}

function pathSection(config, cwd) {
  return firstMapHit(
    config?.paths,
    lookupDirectories(config, cwd),
    (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value),
  )
}

function stripSection(section) {
  const output = { ...section }
  for (const key of SECTION_EXCLUDED) delete output[key]
  return output
}

/**
 * Resolve the config the integration will actually read: environment layer
 * first, then the shared file, then the `harnesses.dsh` override, then the
 * `paths.<directory>` and `banks.<id>` sections — the same precedence as the
 * upstream loader. `harnesses` itself is stripped.
 */
export function effectiveConfig(config, { env = process.env, harness = 'dsh', cwd, bank } = {}) {
  const envLayer = {}
  if (env) {
    for (const [key, name] of ENV_KEYS_ENTRIES) {
      const raw = env[name]
      if (raw === undefined || raw === null) continue
      const value = coerce(key, raw)
      if (value !== undefined) envLayer[key] = value
    }
  }
  const base = mergeLayer(envLayer, config)
  const perHarness = config?.harnesses?.[harness]
  let merged = mergeLayer(base, perHarness)
  const sections = []
  let pathLayer = null
  let bankLayer = null
  if (cwd) {
    const hit = pathSection(merged, cwd)
    if (hit) {
      pathLayer = stripSection(hit.value)
      merged = mergeLayer(merged, pathLayer)
      sections.push(`paths.${hit.key}`)
    }
  }
  if (bank) {
    const section = merged?.banks?.[bank]
    if (section && typeof section === 'object' && !Array.isArray(section)) {
      bankLayer = stripSection(section)
      merged = mergeLayer(merged, bankLayer)
      sections.push(`banks.${bank}`)
    }
  }
  const configOverridesToken = layerOverridesApiToken(config)
    || layerOverridesApiToken(perHarness)
    || layerOverridesApiToken(pathLayer)
    || layerOverridesApiToken(bankLayer)
  const tokenSource = typeof merged.apiToken === 'string' && merged.apiToken.length > 0
    ? (configOverridesToken ? 'config' : 'env')
    : null
  return {
    config: merged,
    envKeys: Object.keys(envLayer),
    harnessKeys: perHarness && typeof perHarness === 'object' ? Object.keys(perHarness) : [],
    fileKeys: config && typeof config === 'object' ? Object.keys(config) : [],
    sections,
    tokenSource,
  }
}

function truthy(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
  return false
}

/**
 * The endpoint and identity the Hindsight integration will actually use, given
 * the effective config and any remaining environment overrides.
 *
 * This checkout is local-only: no value (including a stale `cloud` mode or a
 * remote `apiUrl`) resolves to a remote origin. A missing or unknown mode
 * becomes the local daemon, and a `self-hosted` URL is only kept when it is a
 * loopback address. The request layer independently refuses any non-loopback
 * URL, so this function cannot be the only thing standing between the plugin
 * and the cloud API.
 */
export function effectiveServer(config, env = process.env, options = {}) {
  const rawMode = config.serverMode ?? env.HINDSIGHT_SERVER_MODE
  const apiPort = Number(config.apiPort ?? env.HINDSIGHT_API_PORT ?? DEFAULT_API_PORT) || DEFAULT_API_PORT
  const configuredUrl = config.apiUrl ?? env.HINDSIGHT_API_URL
  const hasConfiguredUrl = typeof configuredUrl === 'string' && configuredUrl.trim() !== ''
  const localUrl = `http://127.0.0.1:${apiPort}`
  const configuredIsLocal = hasConfiguredUrl && isLoopbackUrl(configuredUrl)
  // A local URL without an explicit mode keeps pointing at that local server
  // (the historical self-hosted shape). A remote URL is kept visible only for
  // diagnosis: the daemon command can refuse it and status can name the rejected
  // origin, while the request layer never sends anything there.
  const mode = rawMode === 'daemon'
    ? 'daemon'
    : rawMode === 'self-hosted' && hasConfiguredUrl
      ? 'self-hosted'
      : rawMode === undefined && configuredIsLocal
        ? 'self-hosted'
        : 'daemon'
  const apiUrl = mode === 'self-hosted' && hasConfiguredUrl ? String(configuredUrl).replace(/\/+$/, '') : localUrl
  const rawToken = config.apiToken ?? env.HINDSIGHT_API_TOKEN
  const tokenSet = typeof rawToken === 'string' && rawToken.length > 0
  const disabled = typeof config.disabled === 'boolean' ? config.disabled : truthy(env.HINDSIGHT_DISABLED)
  const tokenSource = !tokenSet
    ? null
    : options.tokenSource
      ? options.tokenSource
      : config.apiToken ? 'config' : env.HINDSIGHT_API_TOKEN ? 'env' : null
  return {
    mode,
    apiUrl,
    tokenSource,
    tokenSet,
    token: tokenSet ? rawToken : undefined,
    disabled,
    localOnly: true,
    // A remote URL in the file is still visible for diagnosis, but mode is
    // forced off it; this flag says the configured origin was rejected.
    blockedRemote: typeof configuredUrl === 'string' && !configuredIsLocal,
    bankId: config.bankId ?? null,
    bankTemplate: config.bankIdTemplate ?? 'coding-agent::{gitProject}',
  }
}

function resolvePathKey(key) {
  const raw = String(key ?? '')
  if (!raw) return ''
  if (/^[a-zA-Z]:[/\\]/.test(raw)) return raw
  const expanded = raw === '~'
    ? homedir()
    : (raw.startsWith('~/') || raw.startsWith('~\\')) ? join(homedir(), raw.slice(2)) : raw
  return resolve(expanded)
}

function normalizePath(value) {
  const normalized = String(value).replaceAll('\\', '/').replace(/\/+$/, '')
  if (process.platform === 'win32' || process.platform === 'darwin' || /^[a-zA-Z]:\//.test(normalized)) {
    return normalized.toLowerCase()
  }
  return normalized
}

const canonicalCache = new Map()
const CANONICAL_TTL_MS = 2000
const CANONICAL_CACHE_MAX = 128

/**
 * A path with symlinks and Windows 8.3 short names resolved, so a `paths` key
 * written the ordinary way matches the directory git reports: macOS temp dirs
 * live behind `/private`, and a CI runner names its temp dir `RUNNER~1`.
 * Only existing resolved paths are cached briefly; ENOENT misses are never cached.
 */
function canonicalPath(value) {
  const absolute = resolve(value)
  const now = Date.now()
  const hit = canonicalCache.get(absolute)
  if (hit && now - hit.at < CANONICAL_TTL_MS) return hit.value
  try {
    const resolved = realpathSync.native(absolute)
    if (canonicalCache.has(absolute)) canonicalCache.delete(absolute)
    canonicalCache.set(absolute, { at: now, value: resolved })
    if (canonicalCache.size > CANONICAL_CACHE_MAX) {
      canonicalCache.delete(canonicalCache.keys().next().value)
    }
    return resolved
  } catch {
    return absolute
  }
}

/**
 * A bank-id template as the integration resolves it. The upstream resolver knows
 * exactly five placeholders — `{gitProject}`, `{project}`, `{harness}`,
 * `{channel}` and `{user}` — and substitutes `unknown` for anything else:
 * `{project}` is the directory name, `{channel}` defaults to `default`, and
 * `{user}` to `anonymous`.
 */
const BANK_PLACEHOLDER = /\{([a-zA-Z_]+)\}/g

export function expandBankTemplate(template, { repo, cwd, harness = 'dsh', env = process.env } = {}) {
  const directory = cwd ? basename(resolve(cwd)) : 'unknown'
  const resolvers = {
    gitProject: () => repo ?? directory,
    project: () => directory,
    harness: () => harness,
    channel: () => env.HINDSIGHT_CHANNEL_ID || 'default',
    user: () => env.HINDSIGHT_USER_ID || 'anonymous',
  }
  return String(template).replace(BANK_PLACEHOLDER, (_, name) => (resolvers[name] ? resolvers[name]() : 'unknown'))
}

/** The `mapPathToBank` bank for `cwd`, matched through the same lookup directories. */
function mappedBank(config, cwd) {
  const hit = firstMapHit(
    config?.mapPathToBank,
    lookupDirectories(config, cwd),
    (value) => typeof value === 'string' && value.length > 0,
  )
  return hit?.value ?? null
}

/**
 * The bank this repository maps to, and why: an explicit path mapping wins,
 * then a static `bankId`, otherwise the template.
 */
export function bankResolution(config, repo, cwd = process.cwd()) {
  const direct = mappedBank(config, cwd)
  const base = direct
    ? { bank: direct, source: 'mapPathToBank' }
    : contractBank(config, repo, cwd)
  const section = config?.banks?.[base.bank]
  if (section && typeof section === 'object' && typeof section.bank === 'string' && section.bank) {
    return { bank: section.bank, source: 'bankSection', base: base.bank }
  }
  return base
}

function contractBank(config, repo, cwd) {
  const dynamic = config?.dynamicBankId ?? !config?.bankId
  if (!dynamic) {
    // A static bank wins; with none configured the integration falls back to its
    // built-in default name rather than templating.
    const bank = typeof config.bankId === 'string' && config.bankId.length > 0 ? config.bankId : 'coding'
    return { bank, source: 'bankId' }
  }
  const template = typeof config?.bankIdTemplate === 'string' && config.bankIdTemplate.length > 0
    ? config.bankIdTemplate
    : 'coding-agent::{gitProject}'
  return { bank: expandBankTemplate(template, { repo, cwd }), source: 'bankIdTemplate' }
}

/**
 * Whether `optInOnly` keeps this directory out of the memory lane. The
 * integration answers this before it resolves a bank, so a status that ignores
 * it would claim a working lane that never injects. Listing a worktree root in
 * `optInPaths` opts its linked worktrees in too.
 */
export function optedOut(config, cwd = process.cwd()) {
  if (!config?.optInOnly) return false
  const directories = lookupDirectories(config, cwd)
  const paths = Array.isArray(config.optInPaths) ? config.optInPaths : []
  const listed = directories.some((directory) => {
    const target = normalizePath(canonicalPath(directory))
    return paths.some((entry) => {
      if (!entry) return false
      const rawKey = resolvePathKey(String(entry))
      if (!rawKey) return false
      const prefix = normalizePath(canonicalPath(rawKey))
      return target === prefix || target.startsWith(`${prefix}/`)
    })
  })
  if (listed) return false
  return !mappedBank(config, cwd)
}

/** Backwards-compatible string-only lookup. */
export function bankIdFor(config, repo, cwd) {
  return bankResolution(config, repo, cwd).bank
}

const MEMORY_BUNDLE = /^(@vectorize-io\/hindsight-coding-agents|dsh-mnemon(-|$))/

function classifyBundle(name) {
  if (name === '@vectorize-io/hindsight-coding-agents') return 'memory'
  if (MEMORY_BUNDLE.test(name)) return 'memory'
  if (name === 'billion-context') return 'compression'
  if (name === 'dsh-context') return 'context'
  return null
}

/** The package name this plugin is loaded as; used only to recognize the active profile. */
const PLUGIN_BUNDLE = '@jameryw/dsh-hindsight-tuner'
const profileCache = new Map()

/** Cached `package.json` of a directory that may be a DSH profile root. */
function profileManifest(directory) {
  const key = resolve(directory)
  const manifestPath = join(key, 'package.json')
  let stamp = 'missing'
  try {
    const stat = statSync(manifestPath, { bigint: true })
    stamp = `${stat.size}:${stat.mtimeNs}`
  } catch {
    stamp = 'missing'
  }
  const hit = profileCache.get(key)
  if (hit && hit.stamp === stamp) return hit.value
  let value = null
  if (stamp !== 'missing') {
    try {
      value = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      value = null
    }
  }
  if (profileCache.size >= 64) profileCache.clear()
  profileCache.set(key, { stamp, value })
  return value
}

/**
 * A DSH profile root declares its bundle list (`dsh.profile`); a plain bundle or
 * application root merely has a `package.json`. The distinction matters because
 * the desktop host passes several directories on `process.argv`, most of which
 * are not profiles.
 */
export function isProfileRoot(directory) {
  if (typeof directory !== 'string' || directory.length === 0) return false
  const manifest = profileManifest(directory)
  if (!manifest) return false
  if (manifest.dsh && typeof manifest.dsh === 'object' && manifest.dsh.profile) return true
  return typeof manifest.name === 'string' && manifest.name.startsWith('dsh-profile-')
}

let profilesDirMemo = null

function profilesUnderHome(env) {
  const base = env.DSH_HOME ? join(env.DSH_HOME, 'profiles') : join(homedir(), '.dsh', 'profiles')
  try {
    const stat = statSync(base, { bigint: true })
    const stamp = `${base}|${stat.mtimeNs}`
    if (profilesDirMemo?.stamp === stamp) return profilesDirMemo.dirs
    const dirs = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(base, entry.name))
      .sort()
    profilesDirMemo = { stamp, dirs }
    return dirs
  } catch {
    return []
  }
}

/**
 * Every directory that may hold the active DSH profile, in priority order.
 *
 * Child processes get `DSH_PROFILE_DIR`, but the DSH desktop host runs plugin
 * code in its own process, passes the active profile directory as a positional
 * argument to its entrypoint, and exports none of those variables. Reading only
 * the environment there reported an installed and loaded memory bundle as "not
 * installed", so `argv` is searched too. When neither source names a profile,
 * the profiles under DSH_HOME are the fallback — preferring the one that lists
 * this plugin keeps a multi-profile host from reporting a sibling profile.
 */
export function profileRoots(env = process.env, argv = process.argv) {
  const roots = []
  const push = (directory) => {
    if (typeof directory !== 'string' || directory.length === 0) return
    const absolute = resolve(directory)
    if (!roots.includes(absolute)) roots.push(absolute)
  }
  if (env.DSH_PROFILE_DIR) push(env.DSH_PROFILE_DIR)
  if (env.DSH_HOME && env.DSH_PROFILE) push(join(env.DSH_HOME, 'profiles', env.DSH_PROFILE))
  if (env.DSH_INSTALL_DIR) push(env.DSH_INSTALL_DIR)
  for (const arg of Array.isArray(argv) ? argv : []) {
    if (isProfileRoot(arg)) push(arg)
  }
  if (roots.length === 0) {
    const candidates = profilesUnderHome(env).filter((directory) => isProfileRoot(directory))
    const loading = candidates.filter((directory) => {
      const bundles = profileManifest(directory)?.dsh?.profile?.bundles
      return Array.isArray(bundles) && bundles.includes(PLUGIN_BUNDLE)
    })
    for (const directory of loading.length > 0 ? loading : candidates) push(directory)
  }
  return roots
}

function compareVersions(left, right) {
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? ''))
    return match ? match.slice(1, 4).map(Number) : null
  }
  const a = parse(left)
  const b = parse(right)
  if (!a || !b) return null
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1
  }
  return 0
}

function packageVersionFrom(start, name) {
  let directory
  try {
    directory = dirname(resolve(start))
  } catch {
    return null
  }
  for (let depth = 0; depth < 10 && directory; depth += 1) {
    const manifest = join(directory, 'node_modules', ...name.split('/'), 'package.json')
    try {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      if (typeof parsed?.version === 'string' && parsed.version) return { version: parsed.version, path: manifest }
    } catch {
      // Keep walking up: a profile may hoist the package several levels above.
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return null
}

/**
 * Cordis runtime facts behind DSH #13554. Compaction and plan-mode moved into
 * an isolate realm in cordis 4.1, so a plugin built against the older realm can
 * keep stale narration unless this is visible in status. The check is read-only
 * and follows the host entrypoint rather than assuming a global install path.
 */
export function cordisRuntimeInfo({ env = process.env, argv = process.argv } = {}) {
  const starts = []
  if (Array.isArray(argv) && typeof argv[1] === 'string') starts.push(argv[1])
  if (env?.DSH_INSTALL_DIR) starts.push(join(env.DSH_INSTALL_DIR, 'package.json'))
  let found = null
  for (const start of starts) {
    found = packageVersionFrom(start, '@deepseek-ai/cordis')
    if (found) break
  }
  const comparison = found ? compareVersions(found.version, CORDIS_ISOLATE_REALM_MIN) : null
  return {
    package: '@deepseek-ai/cordis',
    version: found?.version ?? null,
    path: found?.path ?? null,
    isolateRealm: comparison === null ? null : comparison >= 0,
    minimum: CORDIS_ISOLATE_REALM_MIN,
  }
}

/**
 * DSH #13554 also requires the root Include item for configuration hot reload.
 * `null` means the caller did not supply a config object, so status can say
 * "not checked" instead of asserting a false failure.
 */
export function hotReloadDiagnostics(config = null, { env = process.env, argv = process.argv } = {}) {
  const runtime = cordisRuntimeInfo({ env, argv })
  const rootInclude = config && typeof config === 'object'
    ? Object.prototype.hasOwnProperty.call(config, 'include')
      ? config.include !== false && config.include !== null
      : false
    : null
  return {
    ...runtime,
    rootInclude,
    ok: runtime.isolateRealm === null || rootInclude === null ? null : runtime.isolateRealm && rootInclude,
    note: rootInclude === false
      ? 'root Include item is missing; config hot reload will not reload this plugin'
      : null,
  }
}

let integrationMemo = null

function integrationManifest(path, enabled) {
  try {
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    const version = typeof manifest?.version === 'string' ? manifest.version : null
    return { installed: true, enabled, path, version }
  } catch {
    return { installed: true, enabled, path, version: null }
  }
}

/**
 * The installed Hindsight integration, if this profile ships it. Profile roots
 * come from `profileRoots()`, which reads the environment and — because the
 * desktop host exports none of those variables to plugin code — the host's
 * `argv` and the profiles under DSH_HOME as well.
 */
export function findIntegration({ env = process.env, argv = process.argv } = {}) {
  const roots = profileRoots(env, argv)
  const probes = roots.map((root) => {
    const manifest = join(root, 'node_modules', '@vectorize-io', 'hindsight-coding-agents', 'package.json')
    const profilePkg = profileManifest(root)
    const bundles = profilePkg?.dsh?.profile?.bundles
    const enabled = Array.isArray(bundles) ? bundles.includes('@vectorize-io/hindsight-coding-agents') : true
    try {
      const stat = statSync(manifest, { bigint: true })
      return { manifest, enabled, stamp: `${stat.size}:${stat.mtimeNs}` }
    } catch {
      return { manifest, enabled, stamp: 'missing' }
    }
  })
  const key = probes.map((entry) => `${entry.manifest}=${entry.stamp}:${entry.enabled}`).join('|')
  if (integrationMemo?.key === key) return integrationMemo.value

  let value = { installed: false, enabled: false, path: null, version: null }
  for (const entry of probes) {
    if (entry.stamp !== 'missing') {
      value = integrationManifest(entry.manifest, entry.enabled)
      break
    }
  }
  integrationMemo = { key, value }
  return value
}

let installedBundlesMemo = null

/**
 * Memory-related bundles the profile declares, with their version and whether
 * their patch is in the active bundle list. This is how a stacked memory setup
 * becomes visible: the tuner itself only owns the Hindsight lane.
 */
export function installedBundles(env = process.env, argv = process.argv) {
  const roots = profileRoots(env, argv)
  const profile =
    roots.find((root) => isProfileRoot(root)) ?? roots.find((root) => existsSync(join(root, 'package.json'))) ?? null
  if (!profile) return { profile: null, roots, bundles: [] }

  const manifest = profileManifest(profile)
  if (!manifest) return { profile, roots, bundles: [] }

  const enabled = new Set(Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [])
  const relevantDeps = []
  const stampParts = [profile, roots.join(','), JSON.stringify(manifest?.dsh?.profile?.bundles ?? null)]
  for (const [name, declared] of Object.entries(manifest?.dependencies ?? {})) {
    const kind = classifyBundle(name)
    if (!kind) continue
    const pkgFile = join(profile, 'node_modules', name, 'package.json')
    let fileStamp = 'missing'
    try {
      const st = statSync(pkgFile, { bigint: true })
      fileStamp = `${st.size}:${st.mtimeNs}`
    } catch {
      fileStamp = 'missing'
    }
    stampParts.push(`${name}=${String(declared)}:${fileStamp}`)
    relevantDeps.push({ name, declared, kind, pkgFile, fileStamp })
  }

  const key = stampParts.join('|')
  if (installedBundlesMemo?.key === key) {
    return { profile, roots, bundles: installedBundlesMemo.value.map((bundle) => ({ ...bundle })) }
  }

  const bundles = []
  for (const { name, declared, kind, pkgFile, fileStamp } of relevantDeps) {
    // The manifest usually holds a range ("^0.1.213"); the installed tree holds
    // the version actually running, which is what a diagnosis should report.
    let version = null
    if (fileStamp !== 'missing') {
      try {
        const installed = JSON.parse(readFileSync(pkgFile, 'utf8'))
        if (typeof installed?.version === 'string' && installed.version) version = installed.version
      } catch {
        // A bundle declared but not installed: the declared range is the best fact.
      }
    }
    bundles.push({
      name,
      version: version ?? String(declared),
      declared: String(declared),
      installed: version !== null,
      kind,
      enabled: enabled.has(name),
    })
  }
  installedBundlesMemo = { key, value: bundles }
  return { profile, roots, bundles: bundles.map((bundle) => ({ ...bundle })) }
}

const LEGACY_TOOL = /hindsight_[a-z0-9_]*knowledge_pages?[a-z0-9_]*/g
const TOOL_SCAN_FILES = ['cordis.patch.yml', 'cordis.patch.yaml', 'settings.yaml', 'dsh.yml']
const TOOL_SCAN_SKIP = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml'])
const TOOL_SCAN_LIMIT = 24
let legacyToolsMemo = null

/**
 * Deprecated `hindsight_*_knowledge_page` tool names still referenced by a
 * profile's patches.
 *
 * Upstream renamed the page tools (`hindsight_search_pages`,
 * `hindsight_list_pages`, `hindsight_read_page`) and the old names no longer
 * dispatch. A profile that still permits or mentions them silently loses the
 * page tools, which looks like "Hindsight works but never returns pages" — so
 * `status` names the stale references instead of leaving them to be discovered
 * the hard way. Read-only: nothing is rewritten.
 */
export function legacyToolNames(roots) {
  if (!Array.isArray(roots) || roots.length === 0) return []
  const found = new Map()
  const files = []
  const seen = new Set()
  const dirStamps = []
  const pushFile = (file) => {
    if (seen.has(file) || files.length >= TOOL_SCAN_LIMIT) return
    seen.add(file)
    files.push(file)
  }
  for (const root of roots.slice(0, 8)) {
    for (const name of TOOL_SCAN_FILES) pushFile(join(root, name))
    try {
      const rootStat = statSync(root, { bigint: true })
      dirStamps.push(`${root}=${rootStat.mtimeNs}`)
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (files.length >= TOOL_SCAN_LIMIT) break
        if (!entry.isFile() || TOOL_SCAN_SKIP.has(entry.name.toLowerCase())) continue
        if (!/\.(?:ya?ml|json)$/i.test(entry.name)) continue
        pushFile(join(root, entry.name))
      }
    } catch {
      dirStamps.push(`${root}=missing`)
      // unreadable profile root: nothing to scan there
    }
  }
  const fileEntries = files.map((file) => {
    try {
      const st = statSync(file, { bigint: true })
      return { file, stamp: `${st.size}:${st.mtimeNs}` }
    } catch {
      return { file, stamp: 'missing' }
    }
  })
  const cacheKey = `${dirStamps.join(',')}|${fileEntries.map((e) => `${e.file}=${e.stamp}`).join('|')}`
  if (legacyToolsMemo?.key === cacheKey) {
    return legacyToolsMemo.value.map((entry) => ({ tool: entry.tool, files: [...entry.files] }))
  }

  for (const { file, stamp } of fileEntries) {
    if (stamp === 'missing') continue
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const match of text.match(LEGACY_TOOL) ?? []) {
      if (!found.has(match)) found.set(match, [])
      const owners = found.get(match)
      if (!owners.includes(file)) owners.push(file)
    }
  }
  const value = [...found].map(([tool, owners]) => ({ tool, files: owners }))
  legacyToolsMemo = { key: cacheKey, value }
  return value.map((entry) => ({ tool: entry.tool, files: [...entry.files] }))
}

/** The `{gitProject}` value Hindsight resolves for a directory. */
export function projectName(cwd) {
  return resolveGitInfo(cwd).project
}

function isUnroutedEndpoint404(status, detail) {
  if (status !== 404) return false
  let parsed = detail
  try {
    const obj = JSON.parse(detail)
    if (obj && typeof obj === 'object' && typeof obj.detail === 'string') parsed = obj.detail
  } catch {
    // Use raw detail string when not JSON.
  }
  const lowered = String(parsed ?? '').trim().toLowerCase()
  return lowered === '' || lowered === 'not found'
}

/**
 * One authenticated GET against the bank's page tree. This is the cheapest
 * endpoint that distinguishes the three states that matter: reachable, rejected,
 * or unreachable — without writing anything into the user's memory.
 */
export async function probeServer({ apiUrl, apiToken, tokenProvider, bankId, timeoutMs = 4000 }) {
  if (typeof fetch !== 'function') return { status: 0, ok: false, error: 'fetch is unavailable in this host' }
  const startedAt = Date.now()
  const base = String(apiUrl).replace(/\/+$/, '')
  // Keep the diagnostic probe on the same local-only boundary as the client.
  if (!isLoopbackUrl(base)) return { status: 0, ok: false, error: LOCAL_ONLY_ERROR, url: base }
  const encodedBank = encodeURIComponent(bankId)
  const hit = async (suffix, budgetMs) => {
    const url = `${base}/v1/default/banks/${encodedBank}${suffix}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(150, budgetMs))
    const headers = { accept: 'application/json' }
    if (apiToken) headers.authorization = `Bearer ${apiToken}`
    try {
      const response = await fetch(url, { headers, signal: controller.signal })
      if (response.status === 401 && typeof tokenProvider === 'function') {
        let refreshed = null
        try { refreshed = tokenProvider() } catch { refreshed = null }
        if (typeof refreshed === 'string' && refreshed && refreshed !== apiToken) {
          headers.authorization = `Bearer ${refreshed}`
          const retryRes = await fetch(url, { headers, signal: controller.signal })
          const retryDetail = retryRes.ok ? '' : (await retryRes.text().catch(() => '')).slice(0, 240)
          return { status: retryRes.status, ok: retryRes.ok, detail: retryDetail, url }
        }
      }
      const detail = response.ok ? '' : (await response.text().catch(() => '')).slice(0, 240)
      return { status: response.status, ok: response.ok, detail, url }
    } catch (error) {
      const aborted = error?.name === 'AbortError'
      const code = error?.cause?.code || error?.code || error?.message || String(error)
      return { status: 0, ok: false, error: aborted ? `timed out after ${timeoutMs}ms` : code, url }
    } finally {
      clearTimeout(timer)
    }
  }

  const primary = await hit('/pages/tree', timeoutMs)
  const remaining = timeoutMs - (Date.now() - startedAt)
  if (remaining >= 150 && isUnroutedEndpoint404(primary.status, primary.detail)) {
    const legacy = await hit('/knowledge-base/tree', remaining)
    if (legacy.ok || legacy.status !== 404) return legacy
  }
  return primary
}

/** The diagnostic journal path, honouring the integration's own override. */
export function diagPath() {
  return process.env.HINDSIGHT_DIAG_FILE || join(homedir(), '.hindsight', 'coding-agents-logs', 'diag.jsonl')
}

/** Read at most the last `byteBudget` bytes of a file, dropping a torn head line. */
function readTailWindow(path, byteBudget) {
  const size = statSync(path).size
  if (size === 0) return { text: '', truncated: false }
  const start = Math.max(0, size - byteBudget)
  const length = size - start
  const handle = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    let total = 0
    while (total < length) {
      const bytesRead = readSync(handle, buffer, total, length - total, start + total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    const text = buffer.toString('utf8', 0, total)
    if (start > 0) {
      // Drop any partial UTF-8 character or split first JSONL line at the tail boundary.
      const firstNewline = text.indexOf('\n')
      return { text: firstNewline >= 0 ? text.slice(firstNewline + 1) : '', truncated: true }
    }
    return { text, truncated: false }
  } finally {
    closeSync(handle)
  }
}

function readTailBytes(path, byteBudget) {
  return readTailWindow(path, byteBudget).text
}

function scanTailBackwards(text, limit, accept) {
  const entries = []
  let end = text.length
  while (end > 0 && entries.length < limit) {
    const nl = text.lastIndexOf('\n', end - 1)
    const start = nl + 1
    const line = text.slice(start, end).trim()
    end = nl
    if (!line) continue
    try {
      const entry = JSON.parse(line)
      if (!entry || typeof entry !== 'object') continue
      if (accept && !accept(entry)) continue
      entries.push(entry)
    } catch {
      // A torn line at the tail or buffer boundary is expected while another process appends.
    }
  }
  return entries
}

/**
 * Cheap cache-key fingerprint for one journal file: size, mtime and a hash of
 * the last 256 bytes.
 *
 * Size plus mtime alone can collide when a test or another writer replaces the
 * file within one clock tick; hashing the tail makes the cache key change with
 * the content, without re-parsing the whole journal.
 */
function journalFileStatKey(path) {
  try {
    const stat = statSync(path, { bigint: true })
    const length = Math.min(256, Number(stat.size))
    let hash = 2166136261
    if (length > 0) {
      const fd = openSync(path, 'r')
      try {
        const buffer = Buffer.allocUnsafe(length)
        const bytesRead = readSync(fd, buffer, 0, length, Number(stat.size) - length)
        for (const byte of buffer.subarray(0, bytesRead)) hash = Math.imul(hash ^ byte, 16777619) >>> 0
      } finally {
        closeSync(fd)
      }
    }
    return `${stat.size}:${stat.mtimeNs}:${hash}`
  } catch {
    return 'missing'
  }
}

function diagStatKey() {
  return journalFileStatKey(diagPath())
}

/**
 * This plugin's own journal (the `lib/log.js` record() sink).
 *
 * The Hindsight integration writes `diag.jsonl`; this plugin's v0.24/v0.25
 * record-only families (retrieval routing, memory views/decisions, fact
 * registry) are written by `record()` into the tuner journal instead. Status
 * insights read that journal here so `activity.insights` is additive and needs
 * no index.js change.
 */
export function tunerJournalPath() {
  return join(tunerDir(), 'tuner.jsonl')
}

// Status insights are a 24h view: a bounded tail of each journal segment is
// enough, and the newest `lines` parseable rows match summarizeActivity's bound.
const INSIGHTS_TAIL_BYTES = 1_000_000
const INSIGHTS_MAX_LINES = 500
const INSIGHTS_WINDOW_HOURS = 24
// Actions and modes are a small fixed vocabulary; anything beyond this many
// distinct policy actions collapses into `other` so one corrupted journal line
// cannot grow the status payload without bound.
const INSIGHTS_MAX_ACTIONS = 16
const INSIGHTS_TEXT_CHARS = 120

/**
 * Newest `limit` parseable JSONL entries from one journal file, oldest first.
 *
 * Only the tail bytes are read, so a long-lived install does not turn a status
 * call into a full-file read; a torn line at the byte boundary or a line still
 * being appended is skipped rather than guessed at.
 */
function readNewestJournalEntries(path, limit, byteBudget = INSIGHTS_TAIL_BYTES) {
  if (limit <= 0 || !existsSync(path)) return []
  const initialBudget = Math.min(byteBudget, Math.max(65_536, limit * 512))
  let window
  try {
    window = readTailWindow(path, initialBudget)
  } catch {
    return []
  }
  const acceptObject = (entry) => !Array.isArray(entry)
  let entries = scanTailBackwards(window.text, limit, acceptObject)
  if (entries.length < limit && window.truncated && initialBudget < byteBudget) {
    try {
      window = readTailWindow(path, byteBudget)
      entries = scanTailBackwards(window.text, limit, acceptObject)
    } catch {
      return []
    }
  }
  entries.reverse()
  return entries
}

/**
 * Newest `limit` entries across the active tuner journal and its rotated
 * segment (oldest first). Reading both keeps a 24h insight window intact across
 * the journal's 1 MB rotation, mirroring summarizeTunerJournal.
 */
function readInsightJournalEntries(path, limit) {
  const active = readNewestJournalEntries(path, limit)
  if (active.length >= limit) return active.slice(-limit)
  const rotated = readNewestJournalEntries(`${path}.1`, limit - active.length)
  return [...rotated, ...active].slice(-limit)
}

function insightStatKey(path = null) {
  const file = path ?? tunerJournalPath()
  return `${journalFileStatKey(file)}:${journalFileStatKey(`${file}.1`)}`
}

const INSIGHT_CONTROL_RE = /[\u0000-\u001f\u007f]+/g
const INSIGHT_WS_RE = /\s+/g
const INSIGHT_NEEDS_CLEAN_RE = /[\u0000-\u001f\u007f\t\r\n]|  /
const FACT_COUNTER_MAP = Object.freeze({
  fact_added: 'added',
  fact_promoted: 'promoted',
  fact_invalidated: 'invalidated',
  fact_superseded: 'superseded',
})

/** Coerce a journal field to status-safe text: single line, control-free, bounded. */
function insightText(value, max = INSIGHTS_TEXT_CHARS) {
  if (typeof value !== 'string') return null
  if (!INSIGHT_NEEDS_CLEAN_RE.test(value)) {
    const trimmed = value.trim()
    return trimmed ? (trimmed.length > max ? trimmed.slice(0, max) : trimmed) : null
  }
  const cleaned = value.replace(INSIGHT_CONTROL_RE, ' ').replace(INSIGHT_WS_RE, ' ').trim()
  return cleaned ? cleaned.slice(0, max) : null
}

function insightNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function insightInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : null
}

/** Stable zero shape for the additive `activity.insights` object. */
export function emptyInsights() {
  return {
    retrieval: {
      policyCounts: {},
      lastRetrievalPolicy: null,
      deadlines: { count: 0, expiredCount: 0, maxElapsedMs: 0, last: null },
      // Hierarchy turns only. `attached`/`unattached` say whether leaf recall
      // actually hung on a page, which is what a wrong page tree looks like.
      hierarchy: {
        turns: 0,
        attached: 0,
        unattached: 0,
        grains: {},
        // From `inject_view`: how much of the delivered tree the bank's own
        // search supplied, and how much evidence reached the model.
        views: 0,
        hits: 0,
        evidenceKept: 0,
        evidenceDropped: 0,
        last: null,
      },
    },
    views: { count: 0, last: null },
    decisions: { count: 0, last: null },
    traceErrors: { invalid: 0, failed: 0 },
    facts: {
      added: 0,
      promoted: 0,
      invalidated: 0,
      superseded: 0,
      // v0.28 seed/reconcile lifecycle: journal-derived counters only, never
      // seed-state truth and never claim/evidence text.
      seeded: 0,
      removed: 0,
      seedFailed: 0,
      dryRuns: 0,
      last: null,
      lastSeed: null,
    },
  }
}

/**
 * Aggregate the record-only v0.24/v0.25 journal families into a stable,
 * bounded insights object.
 *
 * These events are diagnostic records, not memory content: `retrieval_policy`
 * is the router decision, `retrieval_deadline` the bounded-read outcome,
 * `memory_view`/`memory_decision` the delivered view and the decision trace id,
 * `fact_*` counters/ids only, and the v0.27/v0.28 `fact_seed_*` rows carry
 * bank/count/bytes/status telemetry (never claim, evidence or a seed-state
 * snapshot). Nothing here carries a prompt or recall body, and this function
 * does not read arbitrary keys beyond the documented fields — so status can
 * never leak memory text through it. The seed counters are journal-derived
 * activity, explicitly not the durable seed-state truth in the facts store.
 *
 * Filtering mirrors summarizeTunerJournal: outside the window is ignored,
 * `eval-*` sessions are always skipped (their convention keeps test traffic out
 * of live activity), and a `bank` argument additionally drops rows tagged with
 * another bank. `path` is for tests; production callers rely on DSH_HOME via
 * tunerDir().
 */
export function summarizeJournalInsights(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const windowHours = Number.isFinite(options.windowHours) && options.windowHours > 0
    ? options.windowHours
    : INSIGHTS_WINDOW_HOURS
  const limit = Number.isFinite(options.lines) && options.lines > 0
    ? Math.min(5000, Math.floor(options.lines))
    : INSIGHTS_MAX_LINES
  const bank = typeof options.bank === 'string' && options.bank.trim() !== '' ? options.bank.trim() : null
  const path = typeof options.path === 'string' && options.path !== '' ? options.path : tunerJournalPath()
  const insights = emptyInsights()

  let entries
  try {
    entries = readInsightJournalEntries(path, limit)
  } catch {
    return insights
  }
  const since = now - windowHours * 3_600_000
  let lastPolicyAt = -Infinity
  let lastHierarchyAt = -Infinity
  let lastDeadlineAt = -Infinity
  let lastViewAt = -Infinity
  let lastDecisionAt = -Infinity
  let lastFactAt = -Infinity
  let lastSeedAt = -Infinity

  for (const entry of entries) {
    const event = typeof entry.event === 'string' ? entry.event : null
    if (event === null) continue
    const ts = insightText(entry.ts, 40)
    const at = ts === null ? Number.NaN : Date.parse(ts)
    if (!Number.isFinite(at) || at < since) continue
    // Evaluation traffic must never look like live memory activity.
    if (typeof entry.session === 'string' && entry.session.startsWith('eval-')) continue
    if (bank !== null && typeof entry.bank === 'string' && entry.bank !== bank) continue

    if (event === 'retrieval_policy') {
      const action = insightText(entry.action, 32) ?? 'unknown'
      if (Object.prototype.hasOwnProperty.call(insights.retrieval.policyCounts, action)) {
        insights.retrieval.policyCounts[action] += 1
      } else if (Object.keys(insights.retrieval.policyCounts).length < INSIGHTS_MAX_ACTIONS) {
        insights.retrieval.policyCounts[action] = 1
      } else {
        insights.retrieval.policyCounts.other = (insights.retrieval.policyCounts.other ?? 0) + 1
      }
      if (at >= lastPolicyAt) {
        lastPolicyAt = at
        insights.retrieval.lastRetrievalPolicy = {
          action: insightText(entry.action, 32),
          reason: insightText(entry.reason, 120),
          policyVersion: insightText(entry.policyVersion, 64),
          mode: insightText(entry.mode, 32),
          budgetTokens: insightNumber(entry.budgetTokens),
          deadlineMs: insightNumber(entry.deadlineMs),
          elapsed: insightNumber(entry.elapsed),
          ts,
        }
      }
      if (action === 'hierarchy') {
        const bucket = insights.retrieval.hierarchy
        bucket.turns += 1
        bucket.attached += insightNumber(entry.attached) ?? 0
        bucket.unattached += insightNumber(entry.unattached) ?? 0
        const grain = insightText(entry.grain, 16)
        if (grain !== null) {
          if (Object.prototype.hasOwnProperty.call(bucket.grains, grain)) bucket.grains[grain] += 1
          else if (Object.keys(bucket.grains).length < 8) bucket.grains[grain] = 1
        }
        if (at >= lastHierarchyAt) {
          lastHierarchyAt = at
          bucket.last = {
            grain,
            channels: Array.isArray(entry.channels)
              ? entry.channels.map((value) => insightText(value, 16)).filter((value) => value !== null).slice(0, 4)
              : [],
            attached: insightNumber(entry.attached),
            unattached: insightNumber(entry.unattached),
            recallBudget: insightNumber(entry.recallBudget),
            ts,
          }
        }
      }
      continue
    }
    if (event === 'retrieval_deadline') {
      const deadline = insights.retrieval.deadlines
      deadline.count += 1
      const expired = entry.expired === true
      if (expired) deadline.expiredCount += 1
      const elapsed = insightNumber(entry.elapsed)
      if (elapsed !== null) deadline.maxElapsedMs = Math.max(deadline.maxElapsedMs, elapsed)
      if (at >= lastDeadlineAt) {
        lastDeadlineAt = at
        deadline.last = {
          budget: insightNumber(entry.budget),
          elapsed,
          expired,
          source: insightText(entry.source, 32),
          ts,
        }
      }
      continue
    }
    if (event === 'inject_view') {
      const policy = insightText(entry.policy, 24)
      if (policy === 'hierarchy') {
        const bucket = insights.retrieval.hierarchy
        bucket.views += 1
        bucket.hits += insightNumber(entry.hits) ?? 0
        bucket.evidenceKept += insightNumber(entry.evidence?.kept) ?? 0
        bucket.evidenceDropped += insightNumber(entry.evidence?.dropped) ?? 0
      }
      continue
    }
    if (event === 'memory_view') {
      insights.views.count += 1
      if (at >= lastViewAt) {
        lastViewAt = at
        insights.views.last = {
          viewId: insightText(entry.viewId, 64),
          mode: insightText(entry.mode, 16),
          tokens: insightNumber(entry.tokens),
          hash: insightText(entry.hash, 64),
          sequence: insightInteger(entry.sequence),
          ts,
        }
      }
      continue
    }
    if (event === 'memory_decision') {
      insights.decisions.count += 1
      if (at >= lastDecisionAt) {
        lastDecisionAt = at
        insights.decisions.last = {
          traceId: insightText(entry.traceId, 64),
          action: insightText(entry.action, 32),
          propensity: insightNumber(entry.propensity),
          viewId: insightText(entry.viewId, 64),
          ts,
        }
      }
      continue
    }
    if (event === 'trace_invalid') {
      insights.traceErrors.invalid += 1
      continue
    }
    if (event === 'trace_failed') {
      insights.traceErrors.failed += 1
      continue
    }
    const factCounter = FACT_COUNTER_MAP[event]
    if (factCounter) {
      insights.facts[factCounter] += 1
      if (at >= lastFactAt) {
        lastFactAt = at
        insights.facts.last = {
          event,
          factId: insightText(entry.factId ?? entry.newFactId ?? entry.oldFactId, 64),
          status: insightText(entry.status, 32),
          ts,
        }
      }
      continue
    }
    if (!SEED_EVENTS.has(event)) continue
    // Seed/reconcile lifecycle (v0.27/v0.28): counts and last-run telemetry
    // only. `seeded` sums successful per-fact upserts (a reconcile's `upserted`
    // is the same successful-seed count), `removed` sums reconcile tombstones,
    // `seedFailed` counts failed runs and `dryRuns` counts zero-write plans.
    const seed = {
      event,
      count: insightInteger(entry.count),
      upserted: insightInteger(entry.upserted),
      unchanged: insightInteger(entry.unchanged),
      removed: insightInteger(entry.removed),
      failed: insightInteger(entry.failed),
      bytes: insightInteger(entry.bytes),
      status: insightText(entry.status, 32) ?? (Number.isFinite(entry.status) ? String(entry.status) : null),
      dryRun: entry.dryRun === true || event === 'fact_seed_dry_run',
      ts,
    }
    if (event === 'fact_seed_ok') {
      insights.facts.seeded += seed.count ?? 0
    } else if (event === 'fact_seed_dry_run') {
      insights.facts.dryRuns += 1
    } else if (event === 'fact_seed_failed') {
      insights.facts.seedFailed += 1
      if (seed.failed === null) seed.failed = 1
    } else if (seed.dryRun) {
      // A dry-run reconcile plans writes but performs none: count the run,
      // never the counts it would have written.
      insights.facts.dryRuns += 1
    } else {
      // fact_seed_reconcile
      insights.facts.seeded += seed.upserted ?? 0
      insights.facts.removed += seed.removed ?? 0
    }
    if (at >= lastSeedAt) {
      lastSeedAt = at
      insights.facts.lastSeed = seed
    }
  }
  return insights
}

let activityCache = null
const ACTIVITY_TTL_MS = 5000

/**
 * Aggregate the integration's own diagnostic journal. Only the newest `lines`
 * records are scanned, and nothing outside the requested window is summarised,
 * so a long-lived machine does not turn a status call into a full log read.
 * Repeated calls reuse the parse until the journal changes or the TTL expires.
 *
 * Additive `insights`: the plugin's own record-only families (retrieval router,
 * memory views/decisions, fact registry) live in the tuner journal, so they are
 * summarised separately by summarizeJournalInsights() and attached here. The
 * returned object's pre-existing fields keep exactly the same shape and values;
 * `insights` is a stable zero shape when the journal has no such events.
 * Options: `bank` filters foreign-bank tuner rows (mirroring
 * summarizeTunerJournal); `journalPath` is a test-only override.
 */
export function summarizeActivity(options = {}) {
  const {
    lines = 500,
    windowHours = 24,
    now = Date.now(),
    harness = 'dsh',
    expectedOrigin = null,
    bank = null,
    journalPath = null,
    insights = true,
  } = options
  const cacheable = lines === 500
    && windowHours === 24
    && options.now === undefined
    && journalPath === null
  const ratioKey = Number.isFinite(options.tokenRatio) && options.tokenRatio > 0 ? Math.round(options.tokenRatio * 100) / 100 : 0.3
  const key = cacheable
    ? `${diagStatKey()}:${insightStatKey(journalPath)}:${harness ?? '*'}:${expectedOrigin ?? ''}:${ratioKey}:${bank ?? ''}:${insights ? '1' : '0'}`
    : null
  if (key !== null && activityCache && activityCache.key === key && Date.now() - activityCache.at < ACTIVITY_TTL_MS) {
    return activityCache.value
  }

  const value = computeActivity(lines, windowHours, now, { harness, expectedOrigin, tokenRatio: options.tokenRatio })
  if (insights) {
    value.insights = summarizeJournalInsights({ windowHours, now, bank, path: journalPath })
  }
  if (key !== null) activityCache = { key, at: Date.now(), value }
  return value
}

// Only a confirmed server round-trip proves the running process reached the
// configured server. `inject_ok` and `inject_pages` are written by this plugin
// after it assembled text locally (a static tool guide counts as an injection),
// so counting them as success would let a stale process look recovered on the
// very line after its pages fetch failed with 401.
const SERVER_SUCCESS_EVENTS = new Set(['pages_ok', 'retain_ok', 'reflect_ok', 'recall_ok'])
const RECALL_INJECT_EVENTS = new Set(['pages_ok', 'reflect_ok', 'recall_ok', 'inject_ok', 'inject_pages'])
// v0.24/v0.25 record-only families. They are written to the tuner journal, not
// the integration diagnostic journal, but classifyMoveEvent is the one semantic
// classifier status consumers use: teaching it these names keeps the mapping
// authoritative instead of forcing every consumer to re-derive it.
const RETRIEVAL_EVENTS = new Set(['retrieval_policy', 'retrieval_deadline'])
const VIEW_EVENTS = new Set(['memory_view'])
const DECISION_EVENTS = new Set(['memory_decision'])
const FACT_EVENTS = new Set([
  'fact_added',
  'fact_promoted',
  'fact_invalidated',
  'fact_superseded',
  // v0.27/v0.28 seed/reconcile lifecycle: still the fact family, but recorded
  // against a bank rather than a single fact id.
  'fact_seed_ok',
  'fact_seed_dry_run',
  'fact_seed_failed',
  'fact_seed_reconcile',
])
// Seed lifecycle events counted by summarizeJournalInsights. Kept separate from
// FACT_EVENTS (classification) because the counters and lastSeed shape are
// specific to seeding/reconciliation.
const SEED_EVENTS = new Set(['fact_seed_ok', 'fact_seed_dry_run', 'fact_seed_failed', 'fact_seed_reconcile'])
const TRACE_ERROR_EVENTS = new Set(['trace_invalid', 'trace_failed'])

/**
 * Semantic class for one move event.
 *
 * The roadmap's "complete records" constraint asks the journal to tell a real
 * injection apart from a degraded one, a timeout, a cache hit and a turn that
 * recalled nothing. The raw event names already carry that information; this
 * mapping gives status/report consumers stable categories so they never have
 * to re-derive them (or mistake inject_ok for a server success).
 */
export function classifyMoveEvent(event) {
  if (RECALL_INJECT_EVENTS.has(event)) {
    return 'injected'
  }
  if (event === 'inject_unchanged') return 'unchanged'
  // Trace errors are checked before the generic `_failed$` fallback: a
  // `trace_failed` is a traced-decision failure, not a memory-read failure.
  if (TRACE_ERROR_EVENTS.has(event)) return 'traceError'
  if (VIEW_EVENTS.has(event)) return 'view'
  if (DECISION_EVENTS.has(event)) return 'decision'
  if (RETRIEVAL_EVENTS.has(event)) return 'retrieval'
  if (FACT_EVENTS.has(event)) return 'fact'
  if (/timeout/i.test(event)) return 'timeout'
  if (/cache/i.test(event)) return 'cacheHit'
  if (/fallback|static_guide/i.test(event)) return 'fallback'
  if (/^(recall_empty|recall_none|no_candidates|nothing_to_inject)$/.test(event)) return 'notRecalled'
  if (/_failed$/.test(event)) return 'failed'
  return 'other'
}

/**
 * Semantic event classes, pinned to the pre-v0.24 shape.
 *
 * The new record-only families are added *lazily* by `countEventClass` only
 * when such an event is actually classified: a journal containing only the
 * historical events therefore serialises byte-identically to older releases
 * (smoke.mjs pins that exact object), while a journal that carries the new
 * families gains `retrieval`/`view`/`decision`/`fact`/`traceError` buckets
 * without moving or renaming the existing ones.
 */
function emptyEventClasses() {
  return {
    injected: 0,
    unchanged: 0,
    fallback: 0,
    timeout: 0,
    cacheHit: 0,
    notRecalled: 0,
    failed: 0,
    other: 0,
  }
}

function countEventClass(classes, event) {
  const name = classifyMoveEvent(event)
  classes[name] = (classes[name] ?? 0) + 1
}

const FAILED_EVENT_RE = /_failed$/
const URL_STRIP_RE = /https?:\/\/\S+/g
const AUTH_FAILURE_RE = /\b401\b|unauthor|authentication|api key/i
const FIRST_URL_RE = /(https?:\/\/[^\s/>)"'\]]+)/
const URL_TRAIL_RE = /[.,;:)"'\]]+$/
const BANK_PATH_RE = /\/banks\/([^/\s?#]+)/

function readMatchingTailEntries(path, limit, harness) {
  const initialBudget = Math.min(TAIL_BUDGET, Math.max(65_536, limit * 512))
  const acceptEntry = (entry) => {
    // Keep daemon starts in the same tail as the harness they belong to: the
    // daemon writes under its own harness name but restarts are global.
    const globalDaemonStart = entry.event === 'daemon_started'
    return !harness || typeof entry.harness !== 'string' || entry.harness === harness || globalDaemonStart
  }
  let window = readTailWindow(path, initialBudget)
  let collected = scanTailBackwards(window.text, limit, acceptEntry)
  if (collected.length < limit && window.truncated && initialBudget < TAIL_BUDGET) {
    window = readTailWindow(path, TAIL_BUDGET)
    collected = scanTailBackwards(window.text, limit, acceptEntry)
  }
  collected.reverse()
  return collected
}

function computeActivity(lines, windowHours, now, { harness = 'dsh', expectedOrigin = null, tokenRatio = null } = {}) {
  // The journal records characters. The caller may pass the tokens-per-character
  // ratio this process actually measured: CJK recall is ~1 token per character,
  // so the 0.3 English baseline would report it at a third of its real size.
  const ratio = Number.isFinite(tokenRatio) && tokenRatio > 0 ? tokenRatio : 0.3
  const empty = {
    path: diagPath(),
    exists: false,
    scanned: 0,
    totals: {},
    recent: {},
    lastInject: null,
    lastSuccess: null,
    lastFailure: null,
    lastDaemonStart: null,
    authFailures: 0,
    injectSizes: [],
    lastEndpoint: null,
    lastBank: null,
    foreignFailures: 0,
    banks: {},
    pages: { events: 0, total: 0, max: 0 },
    classes: emptyEventClasses(),
  }

  if (!empty.path || !existsSync(empty.path)) return empty
  const path = empty.path

  let entries
  try {
    entries = readMatchingTailEntries(path, lines, harness)
  } catch {
    return { ...empty, exists: true, error: 'journal unreadable' }
  }

  const since = now - windowHours * 3_600_000
  const totals = {}
  const recent = {}
  let lastInject = null
  // Newest success confirmed by the server (not a local injection): this is what
  // distinguishes "the process reloaded the config" from "the process still
  // talks to the old server but keeps injecting from its static guide".
  let lastSuccess = null
  let lastSuccessAt = -Infinity
  let lastFailure = null
  let lastDaemonStart = null
  let lastDaemonStartAt = -Infinity
  let lastEndpoint = null
  let lastBank = null
  let authFailures = 0
  let foreignFailures = 0
  let scanned = 0
  const injectSizes = []
  const banks = {}
  const pages = { events: 0, total: 0, max: 0 }
  const classes = emptyEventClasses()

  for (const entry of entries) {
    const event = typeof entry.event === 'string' ? entry.event : 'other'
    const daemonStart = event === 'daemon_started'
    // The journal is shared by every harness that uses this Hindsight install;
    // another harness's failures say nothing about this process. A daemon start
    // is global infrastructure evidence (the daemon writes it under its own
    // harness name), so it is recorded regardless of harness.
    if (harness && typeof entry.harness === 'string' && entry.harness !== harness && !daemonStart) continue
    scanned += 1
    totals[event] = (totals[event] ?? 0) + 1
    const at = Date.parse(entry.ts ?? '')
    const inWindow = Number.isFinite(at) && at >= since
    if (inWindow) {
      recent[event] = (recent[event] ?? 0) + 1
      countEventClass(classes, event)
      if (daemonStart && at >= lastDaemonStartAt) {
        lastDaemonStartAt = at
        lastDaemonStart = { ts: entry.ts, apiUrl: typeof entry.apiUrl === 'string' ? entry.apiUrl : null }
      }
      if (SERVER_SUCCESS_EVENTS.has(event) && at >= lastSuccessAt) {
        lastSuccessAt = at
        lastSuccess = {
          event,
          ts: entry.ts,
          endpoint: typeof entry.endpoint === 'string'
            ? entry.endpoint
            : (typeof entry.apiUrl === 'string' ? entry.apiUrl : null),
        }
      }
      if (event === 'inject_pages' && Number.isFinite(entry.count)) {
        // Pages injection is the other budget: the journal records how many
        // pages a turn actually carried, which is how a binding
        // pageSearchLimit can be told apart from an idle one.
        pages.events += 1
        pages.total += entry.count
        pages.max = Math.max(pages.max, entry.count)
      }
      if (event === 'inject_ok' && Number.isFinite(entry.chars)) {
        lastInject = { chars: entry.chars, tokens: Math.ceil(entry.chars * ratio), ts: entry.ts }
        if (injectSizes.length < 100) injectSizes.push(entry.chars)
      }
      if (FAILED_EVENT_RE.test(event)) {
        const message = String(entry.error ?? '')
        const nonUrl = message.replace(URL_STRIP_RE, '')
        if (AUTH_FAILURE_RE.test(nonUrl)) authFailures += 1
        // The error text carries the request URL, which is how a status can tell
        // that the running process still targets a different server.
        const endpoint = endpointOf(message)
        lastFailure = { event, error: message.slice(0, 200), ts: entry.ts, endpoint }
        lastEndpoint = endpoint
        if (endpoint && expectedOrigin && !sameOrigin(endpoint, expectedOrigin)) foreignFailures += 1
        const bank = bankOf(message)
        if (bank) {
          lastBank = bank
          // Which banks are actually addressed: a mixed history is evidence of
          // a routing change (or a second harness sharing the install).
          banks[bank] = (banks[bank] ?? 0) + 1
        }
      }
    }
  }

  return {
    path,
    exists: true,
    scanned,
    totals,
    recent,
    lastInject,
    lastSuccess,
    lastFailure,
    lastDaemonStart,
    authFailures,
    injectSizes,
    lastEndpoint,
    lastBank,
    foreignFailures,
    banks,
    pages,
    classes,
  }
}

/** Whether two URLs name the same scheme/host/port. */
function sameOrigin(left, right) {
  try {
    return new URL(String(left)).origin.toLowerCase() === new URL(String(right)).origin.toLowerCase()
  } catch {
    return String(left).replace(/\/+$/, '').toLowerCase() === String(right).replace(/\/+$/, '').toLowerCase()
  }
}

/** Origin of the first URL in an error message. */
function endpointOf(message) {
  const match = FIRST_URL_RE.exec(message)
  if (!match) return null
  const raw = match[1].replace(URL_TRAIL_RE, '')
  try {
    return new URL(raw).origin
  } catch {
    return raw.replace(/\/+$/, '')
  }
}

/** The bank id in a `/banks/<id>/...` request path. */
function bankOf(message) {
  const match = BANK_PATH_RE.exec(message)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

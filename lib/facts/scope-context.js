/**
 * Fact scope context: discover the current project/branch/task/tenant identities
 * instead of asking an operator to retype them (v0.42).
 *
 * Why this exists: fact records are scoped by free-form strings
 * (`scope.projectId`, `scope.branch`, `scope.taskId`, `scope.tenantId`). In a
 * multi-agent/team setup the same process may work in several repositories, and
 * a mistyped or guessed project id silently excludes facts from list/seed or
 * hides them from reconcile. This module resolves a *suggested* context from the
 * environment and the current repository, formats it for a command, and never
 * touches the registry: no writes, no HTTP, no shelling out.
 *
 * Precedence and honesty rules:
 *
 * - An explicit `HINDSIGHT_TUNER_PROJECT_ID` wins over the git remote. The
 *   remote is only consulted when the env value is absent or invalid; an invalid
 *   env value is still reported as a warning so a typo does not disappear.
 * - The remote is parsed from `<gitDir>/config` / the worktree common config
 *   (never by running `git`), normalized to `host/owner/repo`, and credentials,
 *   query strings and fragments are stripped. Local/file remotes are rejected.
 * - An absent remote means `projectId: null`; this module does not invent a
 *   project identity from a directory name. Callers must not auto-fill a fact's
 *   scope from this context: it is a suggestion, not a registration.
 * - `agentId` is context-only and never part of a fact scope.
 * - Everything is bounded and deterministic: config reads are capped, env ids
 *   are trimmed/≤200 code points/no control characters, errors carry env var
 *   names (never their values or URL credentials), and malformed input returns a
 *   zero context with warnings instead of throwing.
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'

import { resolveGitBranchFs, resolveGitDirs } from '../git-fs.js'

/** Payload schema id for a resolved scope context. */
export const SCOPE_CONTEXT_SCHEMA = 'dsh-hindsight-tuner/fact-scope-context@1'

/** Maximum code points in one scope id (project/task/tenant/agent/branch). */
export const MAX_SCOPE_ID_CHARS = 200

/** Environment variables that can pin scope context explicitly. */
export const SCOPE_ENV = Object.freeze({
  PROJECT_ID: 'HINDSIGHT_TUNER_PROJECT_ID',
  TASK_ID: 'HINDSIGHT_TUNER_TASK_ID',
  TENANT_ID: 'HINDSIGHT_TUNER_TENANT_ID',
  AGENT_ID: 'HINDSIGHT_TUNER_AGENT_ID',
})

const MAX_REMOTE_URL_CHARS = 2048
const MAX_CONFIG_BYTES = 256 * 1024
const MAX_REMOTES = 64
const MAX_ERRORS = 10
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u
const CONTROL_GLOBAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu
const SCOPE_FIELDS = Object.freeze(['projectId', 'branch', 'taskId', 'tenantId'])
const REMOTE_HEADER_RE = /^\[\s*remote\s+"((?:[^"\\]|\\.)*)"\s*\]$/i
const CONFIG_PAIR_RE = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/

function countCodePoints(text) {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clipText(value, limit = MAX_SCOPE_ID_CHARS) {
  const clean = String(value ?? '').replace(CONTROL_GLOBAL_RE, '?').replace(/\s+/g, ' ').trim()
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

/** Trimmed scope id, or null when empty/too long/control-bearing/non-string. */
export function normalizeScopeId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (CONTROL_RE.test(trimmed)) return null
  if (trimmed.length > MAX_SCOPE_ID_CHARS && countCodePoints(trimmed) > MAX_SCOPE_ID_CHARS) return null
  return trimmed
}

/** Project ids use the same claim-free text rules as every other scope id. */
export function normalizeProjectId(value) {
  return normalizeScopeId(value)
}

function unescapeGitQuoted(value) {
  return value.replace(/\\(.)/g, (_, char) => {
    if (char === 'n') return '\n'
    if (char === 't') return '\t'
    return char
  })
}

/** Remove a git-config inline comment, respecting double quotes/escapes. */
function stripConfigComment(value) {
  let out = ''
  let quoted = false
  let escaped = false
  for (const char of value) {
    if (escaped) {
      out += char
      escaped = false
      continue
    }
    if (char === '\\') {
      out += char
      escaped = true
      continue
    }
    if (char === '"') {
      quoted = !quoted
      out += char
      continue
    }
    if (!quoted && (char === '#' || char === ';')) break
    out += char
  }
  return out
}

/** Parse one git config value: trim, strip comments, unquote when fully quoted. */
function parseConfigValue(raw) {
  if (!raw.includes('#') && !raw.includes(';') && !raw.includes('"') && !raw.includes('\\')) {
    return raw.trim()
  }
  const stripped = stripConfigComment(raw).trim()
  if (stripped.length >= 2 && stripped.startsWith('"') && stripped.endsWith('"')) {
    return unescapeGitQuoted(stripped.slice(1, -1))
  }
  return stripped
}

/** Bounded read; returns null for missing/unreadable/empty files. */
function readConfigText(path) {
  let fd = null
  try {
    fd = openSync(path, 'r')
    const length = Math.min(fstatSync(fd).size, MAX_CONFIG_BYTES)
    if (length <= 0) return null
    const buffer = Buffer.allocUnsafe(length)
    let total = 0
    while (total < length) {
      const bytes = readSync(fd, buffer, total, length - total, total)
      if (bytes <= 0) break
      total += bytes
    }
    if (total <= 0) return null
    return buffer.subarray(0, total).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Read-only diagnostics: a close failure cannot change the result.
      }
    }
  }
}

/**
 * Parse `[remote "name"]` sections and their first `url = ...` value.
 *
 * First url per section wins (matching `git remote get-url`); keys are
 * case-insensitive; a later file overrides the same remote name. Bounded and
 * tolerant: malformed lines are skipped rather than throwing.
 */
function parseRemoteUrls(text, remotes) {
  let current = null
  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const end = nl === -1 ? text.length : nl
    const line = text.slice(pos, end).trim()
    pos = nl === -1 ? text.length : nl + 1
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      const header = REMOTE_HEADER_RE.exec(line)
      if (header) {
        current = unescapeGitQuoted(header[1])
        if (!remotes.has(current)) remotes.set(current, { name: current, url: null })
      } else {
        current = null
      }
      continue
    }
    if (current === null) continue
    const pair = CONFIG_PAIR_RE.exec(line)
    if (!pair || pair[1].toLowerCase() !== 'url') continue
    const url = parseConfigValue(pair[2])
    if (url && !remotes.get(current).url) remotes.get(current).url = url.slice(0, MAX_REMOTE_URL_CHARS)
  }
}

function collectRemoteConfigs(cwd, env) {
  const dirs = resolveGitDirs(cwd, env)
  if (!dirs) return new Map()
  const paths = []
  for (const path of [join(dirs.commonDir, 'config'), join(dirs.gitDir, 'config')]) {
    if (!paths.includes(path)) paths.push(path)
  }
  const merged = new Map()
  for (const path of paths) {
    const text = readConfigText(path)
    if (!text) continue
    const fileRemotes = new Map()
    parseRemoteUrls(text, fileRemotes)
    for (const [name, entry] of fileRemotes) {
      if (entry.url) merged.set(name, entry.url)
    }
  }
  return merged
}

/**
 * All remotes in the current repository, sorted by name.
 *
 * Values are raw config URLs clipped to 2048 chars; `projectId` is the
 * normalized `host/owner/repo` (null when the URL is local/unparseable). Reads
 * only git config files (no shell), bounded to 256 KiB per file and 64 remotes.
 *
 * @param {string} [cwd]
 * @param {object} [env]
 * @returns {Array<{name: string, url: string, projectId: string|null}>}
 */
export function resolveGitRemotes(cwd = process.cwd(), env = process.env) {
  try {
    const merged = collectRemoteConfigs(cwd, env)
    return [...merged.entries()]
      .slice(0, MAX_REMOTES)
      .map(([name, url]) => ({ name, url, projectId: normalizeGitRemote(url) }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  } catch {
    return []
  }
}

/**
 * Raw URL of the `origin` remote from git config, or null.
 *
 * Reads `<commonDir>/config` then `<gitDir>/config` (worktrees share the common
 * config), never runs git, and never throws.
 *
 * @param {string} [cwd]
 * @param {object} [env]
 * @returns {string|null}
 */
export function resolveGitRemoteUrl(cwd = process.cwd(), env = process.env) {
  try {
    const merged = collectRemoteConfigs(cwd, env)
    return merged.get('origin') ?? null
  } catch {
    return null
  }
}

/**
 * Normalize a git remote to canonical `host/owner/repo` (path case preserved).
 *
 * Handles scp-like (`git@host:owner/repo.git`), `https://`, `ssh://` (port
 * dropped), and `git://` forms. Credentials, query strings, fragments, trailing
 * slashes and a trailing `.git` are stripped; the host is lowercased; local
 * paths and `file:` URLs return null. Nested namespaces (e.g. GitLab subgroups)
 * are preserved. Returns null for anything unparseable.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeGitRemote(value) {
  try {
    if (typeof value !== 'string') return null
    const raw = value.trim()
    if (!raw || (raw.length > MAX_REMOTE_URL_CHARS && countCodePoints(raw) > MAX_REMOTE_URL_CHARS)) return null
    if (CONTROL_RE.test(raw)) return null
    if (/^file:/i.test(raw)) return null
    // Local paths: absolute POSIX, relative, home-relative, Windows drive or any
    // backslash form. A git remote must have a host.
    if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')
      || raw.startsWith('~/') || raw.startsWith('.\\') || raw.includes('\\')
      || /^[A-Za-z]:[\\/]/.test(raw)) {
      return null
    }

    let host = ''
    let pathname = ''
    if (raw.includes('://')) {
      let parsed
      try {
        parsed = new URL(raw)
      } catch {
        return null
      }
      const protocol = parsed.protocol.toLowerCase()
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(protocol)) return null
      host = parsed.hostname
      pathname = parsed.pathname
      if (!host || !pathname) return null
      host = host.toLowerCase()
    } else {
      // A scheme-ish prefix without `//` is a malformed URL, not an scp remote
      // (`https:owner/repo` must not silently become host "https").
      if (/^(?:https?|ssh|git|ftp|file):/i.test(raw)) return null
      const scp = /^(?:[^@\s/:]+@)?([^:/\s]+):(.+)$/.exec(raw)
      if (!scp) return null
      host = scp[1].toLowerCase()
      pathname = scp[2]
    }

    pathname = pathname.split('?')[0].split('#')[0]
    pathname = pathname.replace(/^\/+/, '').replace(/\/+$/, '')
    pathname = pathname.replace(/\.git$/i, '').replace(/\/+$/, '')
    if (!pathname) return null
    const segments = pathname.split('/').filter(Boolean)
    if (segments.length < 2) return null
    if (segments.some((segment) => segment === '.' || segment === '..' || CONTROL_RE.test(segment))) return null
    const canonical = `${host}/${segments.join('/')}`
    if (canonical.length > MAX_REMOTE_URL_CHARS) return null
    return canonical
  } catch {
    return null
  }
}

function readEnvId(env, name, errors) {
  const raw = env?.[name]
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    errors.push(`${name} must be a string`)
    return null
  }
  const normalized = normalizeScopeId(raw)
  if (!normalized) {
    if (raw.trim() !== '') {
      errors.push(`${name} is invalid (must be ≤${MAX_SCOPE_ID_CHARS} code points and contain no control characters)`)
    }
    return null
  }
  return normalized
}

function resolveBranch({ cwd, env, gitFs, errors }) {
  let source
  if (typeof gitFs === 'function') {
    source = gitFs
  } else if (isPlainObject(gitFs) && Object.hasOwn(gitFs, 'branch')) {
    source = gitFs.branch
  } else if (isPlainObject(gitFs) && typeof gitFs.resolveGitBranchFs === 'function') {
    source = gitFs.resolveGitBranchFs
  } else {
    source = undefined
  }
  let raw
  try {
    if (source === undefined) raw = resolveGitBranchFs(cwd, env)
    else if (typeof source === 'function') raw = source(cwd, env)
    else raw = source
  } catch {
    errors.push('git branch resolver failed')
    return null
  }
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    errors.push('git branch must be a string or null')
    return null
  }
  const normalized = normalizeScopeId(raw)
  if (!normalized && raw.trim() !== '') {
    errors.push(`git branch is invalid (must be ≤${MAX_SCOPE_ID_CHARS} code points and contain no control characters)`)
  }
  return normalized
}

function resolveRemoteRaw(options, gitFs, cwd, env, errors) {
  if (Object.hasOwn(options, 'remoteUrl')) {
    const explicit = options.remoteUrl
    if (explicit === undefined || explicit === null) return null
    if (typeof explicit !== 'string') {
      errors.push('remoteUrl must be a string or null')
      return null
    }
    return explicit
  }
  if (isPlainObject(gitFs) && Object.hasOwn(gitFs, 'remoteUrl')) {
    const injected = gitFs.remoteUrl
    if (injected === undefined || injected === null) return null
    if (typeof injected !== 'string') {
      errors.push('gitFs.remoteUrl must be a string or null')
      return null
    }
    return injected
  }
  try {
    return resolveGitRemoteUrl(cwd, env)
  } catch {
    errors.push('git remote config read failed')
    return null
  }
}

function scopeKeyFor(scope) {
  const parts = []
  for (const field of SCOPE_FIELDS) {
    const value = scope[field]
    if (typeof value === 'string' && value) parts.push(`${field}=${encodeURIComponent(value)}`)
  }
  return parts.length > 0 ? parts.join('&') : null
}

/**
 * Resolve a suggested fact scope from env + the current repository.
 *
 * Environment ids are read (invalid ones become warnings), the branch comes from
 * an injected `gitFs` branch resolver or `resolveGitBranchFs`, and the project id
 * comes from `HINDSIGHT_TUNER_PROJECT_ID` first, then the `origin` remote parsed
 * from git config (or an injected `remoteUrl`). `agentId` is context-only.
 * Never throws, performs no writes/HTTP, and does not read the fact registry.
 *
 * @param {{cwd?: string, env?: object, remoteUrl?: string|null, gitFs?: object|Function}} [options]
 *   `gitFs.branch` may be a string or function `(cwd, env) => string|null`;
 *   `gitFs.remoteUrl` may inject the remote; an explicit `remoteUrl` (including
 *   `null`) disables the fs config read.
 * @returns {{
 *   schema: string,
 *   projectId: string|null,
 *   projectSource: 'env'|'remote'|null,
 *   branch: string|null,
 *   taskId: string|null,
 *   tenantId: string|null,
 *   agentId: string|null,
 *   scope: object,
 *   scopeKey: string|null,
 *   errors: string[],
 * }}
 */
export function resolveScopeContext(options = {}) {
  const base = () => ({
    schema: SCOPE_CONTEXT_SCHEMA,
    projectId: null,
    projectSource: null,
    branch: null,
    taskId: null,
    tenantId: null,
    agentId: null,
    scope: {},
    scopeKey: null,
    errors: [],
  })
  try {
    const opts = isPlainObject(options) ? options : {}
    const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() !== '' ? opts.cwd : process.cwd()
    const env = isPlainObject(opts.env) ? opts.env : process.env
    const errors = []
    const context = base()
    context.errors = errors

    const envProject = readEnvId(env, SCOPE_ENV.PROJECT_ID, errors)
    context.taskId = readEnvId(env, SCOPE_ENV.TASK_ID, errors)
    context.tenantId = readEnvId(env, SCOPE_ENV.TENANT_ID, errors)
    context.agentId = readEnvId(env, SCOPE_ENV.AGENT_ID, errors)
    context.branch = resolveBranch({ cwd, env, gitFs: opts.gitFs, errors })

    if (envProject) {
      context.projectId = envProject
      context.projectSource = 'env'
    } else {
      const remoteRaw = resolveRemoteRaw(opts, opts.gitFs, cwd, env, errors)
      if (typeof remoteRaw === 'string' && remoteRaw.trim() !== '') {
        const normalizedRemote = normalizeGitRemote(remoteRaw)
        if (normalizedRemote) {
          const projectId = normalizeProjectId(normalizedRemote)
          if (projectId) {
            context.projectId = projectId
            context.projectSource = 'remote'
          } else {
            errors.push('git remote project id is invalid (must be ≤200 code points and contain no control characters)')
          }
        } else {
          errors.push('git remote origin URL could not be normalized to host/owner/repo')
        }
      }
    }

    context.scope = scopeFromContext(context)
    context.scopeKey = scopeKeyFor(context.scope)
    context.errors = errors.slice(0, MAX_ERRORS)
    return context
  } catch {
    const fallback = base()
    fallback.errors = ['scope context resolution failed']
    return fallback
  }
}

/**
 * Project only the fact-scope fields from a context (never `agentId`).
 *
 * Values are re-normalized so a hand-built context cannot smuggle control
 * characters or overlong ids into `scope`; empty/invalid fields are omitted.
 *
 * @param {object|null|undefined} context
 * @returns {{projectId?: string, branch?: string, taskId?: string, tenantId?: string}}
 */
export function scopeFromContext(context) {
  const scope = {}
  if (!isPlainObject(context)) return scope
  for (const field of SCOPE_FIELDS) {
    const value = normalizeScopeId(context[field])
    if (value) scope[field] = value
  }
  return scope
}

/**
 * Render a scope context as bounded, claim-free text.
 *
 * Shows the resolved project and its source, branch/task/tenant/agent (unset
 * markers included), the optional scope key, and warnings. It never includes the
 * raw remote URL, env values for invalid entries, tokens or repository paths.
 *
 * @param {object|null|undefined} context
 * @returns {string}
 */
export function formatScopeContext(context) {
  if (!isPlainObject(context)) return 'fact scope: unavailable.'
  const project = context.projectId
    ? `${clipText(context.projectId)} (source: ${context.projectSource === 'env' || context.projectSource === 'remote' ? context.projectSource : 'unknown'})`
    : '(unset)'
  const lines = [
    `fact scope: project ${project}`
      + ` · branch ${context.branch ? clipText(context.branch) : '(unset)'}`
      + ` · task ${context.taskId ? clipText(context.taskId) : '(unset)'}`
      + ` · tenant ${context.tenantId ? clipText(context.tenantId) : '(unset)'}`
      + ` · agent ${context.agentId ? clipText(context.agentId) : '(unset)'}`,
  ]
  if (typeof context.scopeKey === 'string' && context.scopeKey) {
    lines.push(`scope key: ${clipText(context.scopeKey, 600)}`)
  }
  const errors = Array.isArray(context.errors) ? context.errors : []
  if (errors.length > 0) {
    lines.push(`warnings: ${errors.slice(0, MAX_ERRORS).map((error) => clipText(error, 240)).join('; ')}`)
  }
  return lines.join('\n')
}

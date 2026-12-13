/**
 * Version-aware fact invalidation.
 *
 * A fact is evidence *at a point in the project's history*. The repository moves:
 * a commit is rebased away, the file cited by a `source-code` ref is edited, a
 * path is renamed, or a time-boxed validity expires. This module answers, per
 * fact, "does its evidence still hold against the current working tree/HEAD?" —
 * it never *promotes* anything. Invalidation can only invalidate or report a
 * coverage gap; validity checks must never become a second promotion path.
 *
 * Rules, evaluated in this order per fact:
 *
 *   1. `validity.expiresAt` in the past        -> expired
 *   2. the fact is already `invalidated`/`superseded`
 *                                              -> invalidated, skipped (history is
 *      terminal; branch scope cannot resurrect it)
 *   3. `scope.branch` is set and the current branch differs
 *                                              -> unknown (scope-branch-mismatch)
 *      `scope.branch` is set but the current branch is unknown
 *                                              -> unknown (git branch unavailable)
 *   4. evidence `commitSha` not an ancestor of HEAD
 *                                              -> invalidated (source-commit-not-ancestor)
 *   5. evidence path changed between the evidence commit and HEAD
 *                                              -> invalidated (evidence-path-changed)
 *   6. stored `contentHash` differs from the working-tree file
 *                                              -> invalidated (content-hash-mismatch)
 *   7. evidence path missing from the working tree
 *                                              -> invalidated (evidence-path-missing)
 *   8. an absolute/escaping/unverifiable path, or Git unavailable/timeout
 *                                              -> unknown (coverage gap, never "valid")
 *   9. no version-checkable evidence at all    -> unknown (validity depends on the
 *      promotion validators; this module cannot claim it is current)
 *
 * Branch scope is a precondition, not evidence: a fact scoped to branch `B` is
 * only current *on* `B`. On another branch the honest answer is `unknown` — not
 * `valid` (it is not evidence here) and not `invalidated` (switching branches is
 * not a refutation of the claim). A detached HEAD (or a missing/non-Git working
 * copy) cannot prove a match, so branch-scoped facts become `unknown` with a
 * `git branch unavailable` reason; facts without `scope.branch` keep their
 * existing semantics exactly. Comparison is exact (Git branch names are
 * case-sensitive). A renamed branch therefore reads as a mismatch until the fact
 * is re-scoped — this module never rewrites a fact, and a rename is
 * indistinguishable from a switch without remote history, so it does not guess.
 * Expiry and terminal history keep precedence because time and past
 * invalidation are branch-independent.
 *
 * `unknown` is a first-class answer. "I could not check" is not "it is true",
 * and every consumer (the `/hindsight facts stale` command, a release report)
 * must be able to see the gap and count it. This module never writes a status;
 * only `applyValidity()` may act on its report.
 *
 * I/O is fully injectable so the rules are testable without a real repository:
 * `{ cwd, repoRoot, branch, headSha, now, isAncestor, changedPaths, hashFile,
 * statFile, execGit }`. `branch` is a string or a `(cwd) => string|null` function;
 * it is memoised once per evaluation like `headSha`. Defaults use
 * `execFileSync('git', ['-C', cwd, ...], { timeout, windowsHide: true })` for
 * ancestry/diff (arrays only — never a shell string) and `node:fs` + sha256 for
 * content. Every Git call is bounded (5 s) and memoised for the duration of one
 * `evaluateValidity()` call: a fact with three refs at the same commit runs one
 * ancestor check and one diff, not six Git processes.
 *
 * `lib/git-fs.js` provides pure-FS branch/HEAD probes, bounded commit-ancestry
 * checks, and tree-to-tree changed-path diffs. Whenever objects, bounds, or
 * repository formats cannot be verified directly on disk (or custom hooks are
 * injected), callers fall back transparently to the `git` CLI so a failed
 * command remains distinguishable from a `false` answer.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

import {
  createGitPackSession,
  diffGitTreePathsFs,
  isGitAncestorFs,
  resolveGitBranchFs,
  resolveGitDirs,
  resolveGitHeadFs,
} from '../git-fs.js'
import { FACT_STATUSES } from './model.js'

const GIT_TIMEOUT_MS = 5000
const MAX_GIT_BUFFER = 8 * 1024 * 1024
const MAX_REASONS = 12
const MAX_REASON_CHARS = 240
// The fact model bounds `scope.branch` at 256 characters. A longer injected
// value cannot be a real branch name, so it is treated as unavailable rather
// than compared/truncated into a lucky match.
const MAX_BRANCH_CHARS = 256
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const COMMIT_RE = /^[0-9a-f]{7,64}$/i
const SHA256_RE = /^[0-9a-f]{64}$/i
const PATH_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const VERSIONED_CONTENT_TYPES = new Set(['source-code', 'config-value'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clip(text, limit = MAX_REASON_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

function shortSha(sha) {
  return typeof sha === 'string' ? sha.slice(0, 12) : 'unknown'
}

function toIso(now) {
  if (now instanceof Date) return now.toISOString()
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now).toISOString()
  if (typeof now === 'string' && !Number.isNaN(Date.parse(now))) return new Date(now).toISOString()
  return new Date().toISOString()
}

/** Normalise whatever the caller has into an array of fact records. */
function factsArray(source) {
  if (Array.isArray(source)) return source.filter(isPlainObject)
  if (isPlainObject(source)) {
    // A single record is convenient in tests and future tool code.
    if (typeof source.factId === 'string' && typeof source.claim === 'string') return [source]
    const container = isPlainObject(source.facts) ? source.facts : source
    return Object.values(container).filter(isPlainObject)
  }
  return []
}

/**
 * Default Git runner: arrays only, bounded, no shell, no inheritance of a
 * terminal (Windows-safe).
 *
 * Returns a result object instead of throwing so the caller can distinguish
 * "exit 1 = false" from "could not run" (which must be `unknown`).
 */
export function runGit(cwd, args, options = {}) {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: Number.isSafeInteger(options.maxBuffer) && options.maxBuffer > 0 ? options.maxBuffer : MAX_GIT_BUFFER,
    })
    return { ok: true, code: 0, stdout, stderr: '' }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.status === 'number' ? error.status : null,
      stdout: typeof error?.stdout === 'string' ? error.stdout : '',
      stderr: typeof error?.stderr === 'string' ? error.stderr : '',
      error: clip(error?.message ?? error, 200),
    }
  }
}

/** Default sha256 of a file's exact bytes, or null when it cannot be read. */
export function hashFileSha256(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

/** Default existence/size probe; missing files are a value, not an error. */
export function statFileInfo(path) {
  try {
    const info = statSync(path)
    return { exists: true, size: info.size, mtimeMs: info.mtimeMs }
  } catch {
    return { exists: false, size: 0, mtimeMs: null }
  }
}

/**
 * A repository-relative evidence URI, or a reason it cannot be checked.
 *
 * Absolute paths, `..` traversal and URI-looking values (`user:confirmed`,
 * `https://...`, Windows drive letters) are *outside the repository* from this
 * module's point of view: they can be reported as `unknown`, never silently
 * accepted. Deep path-safety enforcement lives in the validators; this is only
 * the check needed to avoid hashing an unrelated file.
 */
export function resolveEvidencePath(uri, repoRoot) {
  if (typeof uri !== 'string' || uri.trim() === '') {
    return { ok: false, reason: 'evidence uri is missing' }
  }
  const raw = uri.trim()
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, reason: `evidence uri ${JSON.stringify(clip(raw, 80))} contains control characters` }
  }
  const normalized = raw.replace(/\\/g, '/')
  if (PATH_SCHEME_RE.test(normalized)) {
    return { ok: false, reason: `evidence uri ${JSON.stringify(clip(raw, 80))} is not a repository-relative path` }
  }
  if (isAbsolute(normalized)) {
    return { ok: false, reason: `evidence uri ${JSON.stringify(clip(raw, 80))} is outside the repository` }
  }
  const cleaned = normalized.replace(/^\.\//, '')
  const segments = cleaned.split('/')
  if (segments.some((segment) => segment === '..')) {
    return { ok: false, reason: `evidence uri ${JSON.stringify(clip(raw, 80))} escapes the repository` }
  }
  if (cleaned === '' || cleaned === '.') {
    return { ok: false, reason: 'evidence uri does not name a file' }
  }
  const root = resolve(repoRoot)
  const absolute = resolve(root, cleaned)
  const relativePath = relative(root, absolute)
  if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    return { ok: false, reason: `evidence uri ${JSON.stringify(clip(raw, 80))} is outside the repository` }
  }
  return { ok: true, relative: relativePath.replace(/\\/g, '/'), absolute }
}

/**
 * Resolve the injected/default I/O once per validity evaluation.
 *
 * Memoisation matters: one batch over up to 500 facts with the same HEAD would
 * otherwise spawn a Git process per ref. Results are cached by their inputs;
 * a `null` (unavailable) result is cached too, so a missing Git installation is
 * probed once.
 */
function createRuntime(context = {}) {
  const cwd = resolve(typeof context.cwd === 'string' && context.cwd.trim() ? context.cwd : process.cwd())
  const repoRoot = resolve(typeof context.repoRoot === 'string' && context.repoRoot.trim() ? context.repoRoot : cwd)
  const now = Number.isFinite(context.now) ? context.now : Date.now()
  const timeoutMs = Number.isSafeInteger(context.gitTimeoutMs) && context.gitTimeoutMs > 0
    ? context.gitTimeoutMs
    : GIT_TIMEOUT_MS
  const hasCustomExecGit = typeof context.execGit === 'function'
  const execGit = hasCustomExecGit
    ? context.execGit
    : (dir, args, options) => runGit(dir, args, { ...options, timeoutMs })

  let headProbed = false
  let headVerifiedFromRepo = false
  let headValue = null
  let gitDirsProbed = false
  let gitDirsValue = null
  let packSession = null
  const commitCache = new Map()
  const ancestorCache = new Map()
  const changedPathsCache = new Map()
  const hashFileCache = new Map()
  const statFileCache = new Map()

  function getGitDirs() {
    if (!gitDirsProbed) {
      gitDirsProbed = true
      try {
        gitDirsValue = resolveGitDirs(cwd)
      } catch {
        gitDirsValue = null
      }
    }
    return gitDirsValue
  }

  function getPackSession() {
    if (packSession) return packSession
    const dirs = getGitDirs()
    if (!dirs) return null
    packSession = createGitPackSession(dirs)
    return packSession
  }

  function close() {
    if (packSession) {
      packSession.close()
      packSession = null
    }
  }

  function probeHead() {
    if (headProbed) return headValue
    headProbed = true
    let value = null
    if (Object.prototype.hasOwnProperty.call(context, 'headSha')) {
      if (typeof context.headSha === 'function') {
        try {
          value = context.headSha(cwd)
        } catch {
          value = null
        }
      } else {
        value = context.headSha
      }
    } else if (hasCustomExecGit) {
      const result = execGit(cwd, ['rev-parse', 'HEAD'], { timeoutMs })
      value = result?.ok ? String(result.stdout ?? '').trim() : null
    } else {
      let fsHead = null
      try {
        fsHead = resolveGitHeadFs(cwd)
      } catch {
        fsHead = null
      }
      if (fsHead) {
        value = fsHead
        headVerifiedFromRepo = true
      } else if (getGitDirs() !== null || (existsSync(join(cwd, 'HEAD')) && existsSync(join(cwd, 'objects')))) {
        const result = execGit(cwd, ['rev-parse', 'HEAD'], { timeoutMs })
        value = result?.ok ? String(result.stdout ?? '').trim() : null
        if (value) headVerifiedFromRepo = true
      }
    }
    headValue = typeof value === 'string' && COMMIT_RE.test(value.trim()) ? value.trim().toLowerCase() : null
    return headValue
  }

  let branchProbed = false
  let branchValue = null

  /**
   * Resolve the current branch once per evaluation. `context.branch` may be a
   * string or a `(cwd) => string|null` function (tests/remote runners); the
   * default is the pure-FS HEAD probe, which spawns nothing and returns null for
   * detached HEAD / non-repository / unreadable layouts. A null/empty/overlong
   * value means "unknown", never an empty-string branch.
   */
  function probeBranch() {
    if (branchProbed) return branchValue
    branchProbed = true
    let value
    if (Object.prototype.hasOwnProperty.call(context, 'branch')) {
      if (typeof context.branch === 'function') {
        try {
          value = context.branch(cwd)
        } catch {
          value = null
        }
      } else {
        value = context.branch
      }
    } else {
      try {
        value = resolveGitBranchFs(cwd)
      } catch {
        value = null
      }
    }
    const trimmed = typeof value === 'string' ? value.trim() : ''
    branchValue = trimmed && trimmed.length <= MAX_BRANCH_CHARS && !CONTROL_RE.test(trimmed) ? trimmed : null
    return branchValue
  }

  function isAncestor(ancestorSha, descendantSha) {
    const key = `${ancestorSha}\u0000${descendantSha}`
    if (ancestorCache.has(key)) return ancestorCache.get(key)
    let value
    if (typeof context.isAncestor === 'function') {
      try {
        const raw = context.isAncestor(cwd, ancestorSha, descendantSha)
        value = raw === true ? true : raw === false ? false : null
      } catch {
        value = null
      }
    } else if (!hasCustomExecGit && headVerifiedFromRepo && ancestorSha === headValue && descendantSha === headValue) {
      value = true
    } else {
      let fsResult = null
      if (!hasCustomExecGit) {
        const dirs = getGitDirs()
        if (dirs) {
          try {
            fsResult = isGitAncestorFs(dirs, ancestorSha, descendantSha, {
              session: getPackSession(),
              commitCache,
            })
          } catch {
            fsResult = null
          }
        }
      }
      if (fsResult !== null) {
        value = fsResult
      } else {
        const result = execGit(cwd, ['merge-base', '--is-ancestor', ancestorSha, descendantSha], { timeoutMs })
        if (result?.ok) value = true
        else if (result?.code === 1) value = false
        else value = null
      }
    }
    ancestorCache.set(key, value)
    return value
  }

  function changedPaths(fromSha, toSha) {
    const key = `${fromSha}\u0000${toSha}`
    if (changedPathsCache.has(key)) return changedPathsCache.get(key)
    let value
    if (typeof context.changedPaths === 'function') {
      try {
        const raw = context.changedPaths(cwd, fromSha, toSha)
        if (Array.isArray(raw)) {
          const paths = new Set()
          for (const entry of raw) {
            if (typeof entry === 'string') paths.add(entry.replace(/\\/g, '/'))
          }
          value = paths
        } else {
          value = null
        }
      } catch {
        value = null
      }
    } else {
      let fsPaths = null
      if (!hasCustomExecGit) {
        const dirs = getGitDirs()
        if (dirs) {
          try {
            fsPaths = diffGitTreePathsFs(dirs, fromSha, toSha, {
              session: getPackSession(),
              commitCache,
            })
          } catch {
            fsPaths = null
          }
        }
      }
      if (fsPaths !== null) {
        value = fsPaths
      } else {
        // `--name-status -M` reports renames as both old and new paths, which is
        // what "did the cited path move?" needs; plain --name-only would only
        // report the destination.
        const result = execGit(cwd, ['diff', '--no-ext-diff', '--name-status', '-M', fromSha, toSha], { timeoutMs })
        if (!result?.ok) {
          value = null
        } else {
          const paths = new Set()
          for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
            if (!line.trim()) continue
            const parts = line.split('\t')
            if (parts.length >= 3 && /^[RC]/.test(parts[0])) {
              paths.add(parts[1].replace(/\\/g, '/'))
              paths.add(parts[2].replace(/\\/g, '/'))
            } else if (parts.length >= 2) {
              paths.add(parts[1].replace(/\\/g, '/'))
            }
          }
          value = paths
        }
      }
    }
    changedPathsCache.set(key, value)
    return value
  }

  function hashFile(absolutePath) {
    if (typeof context.hashFile === 'function') {
      try {
        const value = context.hashFile(absolutePath)
        return typeof value === 'string' && SHA256_RE.test(value) ? value.toLowerCase() : null
      } catch {
        return null
      }
    }
    if (hashFileCache.has(absolutePath)) return hashFileCache.get(absolutePath)
    const digest = hashFileSha256(absolutePath)
    hashFileCache.set(absolutePath, digest)
    return digest
  }

  function statFile(absolutePath) {
    if (typeof context.statFile === 'function') {
      try {
        const value = context.statFile(absolutePath)
        return isPlainObject(value) ? value : { exists: false }
      } catch {
        return { exists: false }
      }
    }
    if (statFileCache.has(absolutePath)) return statFileCache.get(absolutePath)
    const info = statFileInfo(absolutePath)
    statFileCache.set(absolutePath, info)
    return info
  }

  return {
    cwd,
    repoRoot,
    now,
    timeoutMs,
    head: probeHead,
    isAncestor,
    changedPaths,
    hashFile,
    statFile,
    branch: probeBranch,
    close,
    gitProbed: () => headProbed,
    gitAvailable: () => (headProbed ? headValue !== null : null),
  }
}

function pushReason(reasons, text) {
  if (reasons.length >= MAX_REASONS) return
  reasons.push(clip(text))
}

/**
 * Overlay `fact.scope.branch` onto an evaluation result.
 *
 * Branch scope is a precondition: a fact scoped to branch `B` cannot be called
 * current on another branch, and cannot be called invalidated either — its
 * evidence may well still hold where the fact belongs. Both a mismatch and an
 * undeterminable branch (detached HEAD, no repository, injected null) therefore
 * produce `unknown` with `checked: true`, keeping the evidence reasons for
 * diagnosis. Facts without `scope.branch` are returned untouched, so the
 * pre-branch semantics are preserved bit for bit.
 *
 * Claim-free: the reason names the scope branch only, never `fact.claim` or
 * evidence content. Nothing is written to the fact or the registry; a new result
 * object is returned.
 */
function applyBranchScope(fact, runtime, result) {
  const rawScope = fact?.scope?.branch
  const scopedBranch = typeof rawScope === 'string' ? rawScope.trim() : ''
  if (!scopedBranch) return result
  const currentBranch = runtime.branch()
  if (currentBranch === null) {
    // Do not pretend a match: detached HEAD / non-repo tells us nothing about
    // whether this branch-scoped fact belongs here.
    return {
      ...result,
      status: 'unknown',
      checked: true,
      reasons: [
        `git branch unavailable (detached HEAD or not a repository); cannot verify scope.branch ${clip(scopedBranch, 120)}`,
        ...result.reasons,
      ].slice(0, MAX_REASONS),
    }
  }
  if (currentBranch !== scopedBranch) {
    return {
      ...result,
      status: 'unknown',
      checked: true,
      reasons: [
        `scope-branch-mismatch (scoped to ${clip(scopedBranch, 120)})`,
        ...result.reasons,
      ].slice(0, MAX_REASONS),
    }
  }
  return result
}

/**
 * Check one evidence ref.
 *
 * @returns {{status: 'pass'|'invalidated'|'unknown'|'unchecked', versioned: boolean, checked: boolean, reasons: string[]}}
 */
function evaluateEvidenceRef(ref, index, runtime) {
  const reasons = []
  let versioned = false
  let checked = false
  let invalidated = false
  let unknown = false

  const type = typeof ref?.type === 'string' ? ref.type : 'unknown'
  const commit = typeof ref?.commitSha === 'string' && COMMIT_RE.test(ref.commitSha)
    ? ref.commitSha.toLowerCase()
    : null
  const contentHash = typeof ref?.contentHash === 'string' && SHA256_RE.test(ref.contentHash)
    ? ref.contentHash.toLowerCase()
    : null
  const uri = typeof ref?.uri === 'string' ? ref.uri : null
  const pathInfo = uri === null ? { ok: false, reason: 'evidence uri is missing' } : resolveEvidencePath(uri, runtime.repoRoot)

  if (commit !== null) {
    versioned = true
    checked = true
    const head = runtime.head()
    if (head === null) {
      unknown = true
      pushReason(reasons, `evidence[${index}] (${type}) commit ${shortSha(commit)}: Git HEAD is unavailable, cannot verify ancestry (coverage gap)`)
    } else {
      const ancestor = runtime.isAncestor(commit, head)
      if (ancestor === false) {
        invalidated = true
        pushReason(reasons, `evidence[${index}] (${type}) commit ${shortSha(commit)} is not an ancestor of HEAD ${shortSha(head)}`)
      } else if (ancestor === null) {
        unknown = true
        pushReason(reasons, `evidence[${index}] (${type}) commit ${shortSha(commit)}: ancestry could not be checked (Git unavailable, timed out, or unknown commit)`)
      } else if (uri !== null) {
        // The commit is reachable; now check whether the cited path moved since
        // then. An unverifiable path is a coverage gap, never a pass.
        if (!pathInfo.ok) {
          unknown = true
          pushReason(reasons, `evidence[${index}] (${type}) ${pathInfo.reason}; cannot check for drift (coverage gap)`)
        } else if (commit !== head) {
          const paths = runtime.changedPaths(commit, head)
          if (paths === null) {
            unknown = true
            pushReason(reasons, `evidence[${index}] (${type}) path ${pathInfo.relative}: changed paths could not be listed (Git unavailable or diff failed)`)
          } else if (paths.has(pathInfo.relative)) {
            invalidated = true
            pushReason(reasons, `evidence[${index}] (${type}) path ${pathInfo.relative} changed between ${shortSha(commit)} and HEAD ${shortSha(head)}`)
          }
        }
      }
    }
  }

  // Content assertions are independent of Git history: a stored sha256 either
  // matches the file on disk right now or it does not.
  const wantsContentCheck = contentHash !== null && VERSIONED_CONTENT_TYPES.has(type)
  if (wantsContentCheck) {
    versioned = true
    checked = true
    if (!pathInfo.ok) {
      unknown = true
      pushReason(reasons, `evidence[${index}] (${type}) ${pathInfo.reason}; cannot verify its content hash (coverage gap)`)
    } else {
      const stat = runtime.statFile(pathInfo.absolute)
      if (!stat || stat.exists !== true) {
        invalidated = true
        pushReason(reasons, `evidence[${index}] (${type}) file ${pathInfo.relative} is missing from the working tree`)
      } else {
        const actual = runtime.hashFile(pathInfo.absolute)
        if (actual === null) {
          unknown = true
          pushReason(reasons, `evidence[${index}] (${type}) file ${pathInfo.relative} could not be hashed (coverage gap)`)
        } else if (actual !== contentHash) {
          invalidated = true
          pushReason(reasons, `evidence[${index}] (${type}) content hash mismatch for ${pathInfo.relative} (stored ${contentHash.slice(0, 12)}..., actual ${actual.slice(0, 12)}...)`)
        }
      }
    }
  }

  if (!versioned) return { status: 'unchecked', versioned: false, checked: false, reasons: [] }
  if (invalidated) return { status: 'invalidated', versioned, checked, reasons }
  if (unknown) return { status: 'unknown', versioned, checked, reasons }
  return { status: 'pass', versioned, checked, reasons: [] }
}

/**
 * Evaluate one fact against the current repository state.
 *
 * Exported separately because a tool handler that already has one fact should
 * not build a batch; the batch version still shares one I/O runtime. Branch
 * scope applies here too: a fact scoped to another branch (or evaluated where
 * the branch cannot be determined) is `unknown`, never `valid`.
 *
 * @param {object} fact
 * @param {object} [context] injectable I/O, see the module comment
 * @returns {{factId: string, revision: number|null, status: 'valid'|'invalidated'|'expired'|'unknown', reasons: string[], checked: boolean, evidence: object[]}}
 */
export function evaluateFactValidity(fact, context = {}) {
  const runtime = createRuntime(context)
  try {
    return evaluateFactWithRuntime(fact, runtime)
  } finally {
    runtime.close()
  }
}

function evaluateFactWithRuntime(fact, runtime) {
  const factId = typeof fact?.factId === 'string' ? fact.factId : ''
  const revision = Number.isSafeInteger(fact?.revision) ? fact.revision : null
  const status = typeof fact?.status === 'string' ? fact.status : 'candidate'
  const expiresAt = Number.isFinite(fact?.validity?.expiresAt) ? fact.validity.expiresAt : null
  const reasons = []
  const evidenceResults = []

  if (expiresAt !== null && expiresAt <= runtime.now) {
    return {
      factId,
      revision,
      status: 'expired',
      reasons: [`validity.expiresAt ${toIso(expiresAt)} has passed`],
      checked: true,
      evidence: [],
    }
  }

  if (status === 'invalidated' || status === 'superseded') {
    // Terminal history: it cannot become valid again, and re-reporting it as
    // invalidated would make `applyValidity()` look busy for no reason.
    return {
      factId,
      revision,
      status: 'invalidated',
      reasons: [`fact is already ${status}`],
      checked: false,
      skipped: true,
      evidence: [],
    }
  }

  const refs = Array.isArray(fact?.evidenceRefs) ? fact.evidenceRefs : []
  if (refs.length === 0) {
    return applyBranchScope(fact, runtime, {
      factId,
      revision,
      status: 'unknown',
      reasons: ['no evidenceRefs: version-aware validity cannot be established'],
      checked: false,
      evidence: [],
    })
  }

  let checked = false
  let versioned = 0
  let invalidated = 0
  let unknown = 0
  for (let index = 0; index < refs.length; index += 1) {
    const result = evaluateEvidenceRef(refs[index], index, runtime)
    checked = checked || result.checked
    if (result.versioned) versioned += 1
    if (result.status === 'invalidated') invalidated += 1
    if (result.status === 'unknown') unknown += 1
    for (const reason of result.reasons) pushReason(reasons, reason)
    evidenceResults.push({
      index,
      type: typeof refs[index]?.type === 'string' ? refs[index].type : null,
      status: result.status,
      reasons: result.reasons.slice(0, 3),
    })
  }

  if (invalidated > 0) {
    return applyBranchScope(fact, runtime, {
      factId, revision, status: 'invalidated', reasons: reasons.slice(0, MAX_REASONS), checked, evidence: evidenceResults,
    })
  }
  if (versioned === 0) {
    // Everything on the fact is an assertion this module cannot check (a user
    // confirmation, a recorded test result pass...). That is not evidence the
    // fact is current, so it is honestly unknown rather than silently valid.
    return applyBranchScope(fact, runtime, {
      factId,
      revision,
      status: 'unknown',
      reasons: ['no version-checkable evidence (no commitSha or contentHash to verify); validity depends on the promotion validators'],
      checked,
      evidence: evidenceResults,
    })
  }
  if (unknown > 0) {
    return applyBranchScope(fact, runtime, {
      factId, revision, status: 'unknown', reasons: reasons.slice(0, MAX_REASONS), checked, evidence: evidenceResults,
    })
  }
  return applyBranchScope(fact, runtime, {
    factId, revision, status: 'valid', reasons: [], checked, evidence: evidenceResults,
  })
}

/**
 * Evaluate a collection of facts deterministically (sorted by fact id).
 *
 * @param {object|object[]} facts registry state, facts map, record array, or one record
 * @param {object} [context] injectable I/O (`cwd`, `branch`, `headSha`, `now`,
 *   `isAncestor`, `changedPaths`, `hashFile`, `statFile`, `execGit`,
 *   `gitTimeoutMs`); `branch` is a string or `(cwd) => string|null`
 * @returns {{
 *   checkedAt: string,
 *   cwd: string,
 *   repoRoot: string,
 *   headSha: string|null,
 *   gitAvailable: boolean|null,
 *   branch: string|null,
 *   results: object[],
 *   counts: {total: number, valid: number, invalidated: number, expired: number, unknown: number},
 *   coverage: {checkedFacts: number, unknownFacts: number, noVersionEvidenceFacts: number, gitUnavailable: boolean|null},
 * }}
 */
export function evaluateValidity(facts, context = {}) {
  const runtime = createRuntime(context)
  try {
    const records = factsArray(facts)
      .slice()
      .sort((left, right) => String(left?.factId ?? '').localeCompare(String(right?.factId ?? '')))
    const results = records.map((record) => evaluateFactWithRuntime(record, runtime))
    const counts = { total: results.length, valid: 0, invalidated: 0, expired: 0, unknown: 0 }
    for (const result of results) {
      if (Object.prototype.hasOwnProperty.call(counts, result.status)) counts[result.status] += 1
    }
    const checkedAt = toIso(runtime.now)
    const gitAvailable = runtime.gitAvailable()
    const noVersionEvidenceFacts = results.filter((result) =>
      result.status === 'unknown'
      && result.reasons.some((reason) => reason.includes('no version-checkable evidence'))).length
    return {
      checkedAt,
      cwd: runtime.cwd,
      repoRoot: runtime.repoRoot,
      headSha: runtime.gitProbed() ? runtime.head() : null,
      gitAvailable,
      // Additive (v0.33): the branch the validity answer was judged against, or
      // null when it could not be determined. Consumers can compare it with
      // `scope-branch-mismatch` reasons without re-probing Git.
      branch: runtime.branch(),
      results,
      counts,
      coverage: {
        checkedFacts: results.filter((result) => result.checked).length,
        unknownFacts: counts.unknown,
        noVersionEvidenceFacts,
        gitUnavailable: gitAvailable === false,
      },
    }
  } finally {
    runtime.close()
  }
}

/** Statuses that `evaluateValidity` can return (exported for consumers/tests). */
export const VALIDITY_STATUSES = Object.freeze(['valid', 'invalidated', 'expired', 'unknown'])

// Keep the canonical status vocabulary importable from one place for future
// tool output; this module never writes statuses except through the registry.
export { FACT_STATUSES }

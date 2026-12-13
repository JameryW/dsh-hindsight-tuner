/**
 * Git evidence validator (`id: 'git'`).
 *
 * Validates `git-diff` and `source-code` evidence refs whose provenance is a
 * Git commit (`commitSha`). This is the only validator that can check a claim
 * pinned to history, which matters because the working tree may legitimately
 * move on after a fact was recorded.
 *
 * What a passing check proves (and what it does not):
 *   - the commit exists and resolves to a commit object;
 *   - when the ref supplies a `uri` path, that path exists in the commit tree;
 *   - when the ref supplies a `contentHash`, the SHA-256 of `git show
 *     <commit>:<path>` equals it.
 * It does not prove the commit is an ancestor of HEAD (that is the Fact
 * Registry's version-aware invalidation problem, not an evidence check), it does
 * not inspect a diff against the parent (a `git-diff` ref with commit + path is
 * "this path at this commit", enough to later detect drift), and it is not a
 * signature/identity check on the committer.
 *
 * Safety boundary:
 *   - Arguments are always passed to `execFileSync` as an array. Nothing is
 *     interpolated into a shell string, so a path containing `;`, `$()`, quotes
 *     or spaces stays one path argument.
 *   - A ref's path is rejected before any Git call when it is absolute, uses a
 *     drive/UNC form, contains control characters, or contains `..` segments.
 *     `ls-tree` receives `--` before the path and `show` receives the
 *     `<commit>:<path>` object spec as a single argument, so nothing stored in
 *     evidence can be re-parsed as an option.
 *   - The default runner reads no environment file, writes nothing, strips
 *     repository-redirecting `GIT_*` variables from the child environment, and
 *     ignores stderr (environment problems are detected by the pure-FS
 *     repository pre-check instead of by parsing Git output).
 *
 * Status mapping is deliberately conservative: a missing commit/path or a hash
 * mismatch is `fail` (the claim is contradicted), while "git is not installed",
 * a spawn failure/timeout, a non-repository directory or an unreadable repository
 * is `unknown` (the claim could not be checked — it must not pass and must not be
 * recorded as false evidence either).
 *
 * Evidence `uri` paths are repository-root-relative. The root is discovered from
 * `cwd` through the pure-FS `lib/git-fs.js` reader before any process starts, and
 * the default runner runs at that root, so a session started in a subdirectory
 * resolves the same blob for `ls-tree` and `show`. An injected runner receives the
 * same path arguments and is expected to run against the repository root.
 *
 * Tests can inject `context.git(argsArray)` to record arguments or to simulate
 * git being absent (return `null`); the default runner lives here so a caller
 * does not have to construct a child process itself.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

import { readGitPathAtCommitFs, resolveGitDirs } from '../git-fs.js'
import { combineValidationResults, createValidator } from './registry.js'

/** Stable validator id (`EvidenceRef.validatorId` / coverage attribution). */
export const GIT_VALIDATOR_ID = 'git'

/** Evidence types this validator owns. */
export const GIT_EVIDENCE_TYPES = Object.freeze(['git-diff', 'source-code'])

/** Wall-clock ceiling for one git invocation. Validation is best effort. */
export const GIT_TIMEOUT_MS = 5000

const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i
const SHA256_RE = /^[0-9a-f]{64}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const MAX_STDERR_CHARS = 200
// Errors that mean "this environment cannot answer", not "the assertion is
// false". Keeping them separated is what makes `unknown` honest.
const ENVIRONMENT_ERROR_RE = /not a git repository|outside repository|dubious ownership|cannot chdir|could not lock|unable to access|permission denied|operation not permitted|no such file or directory|cannot run git|is not a git command/i

/** Git env vars that would redirect `-C <cwd>` to a different repository. */
const REPOSITORY_OVERRIDE_ENV = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
])

/**
 * Environment for the default runner: the inherited environment minus any
 * variables that would redirect repository discovery. Evidence validation must
 * be bound to the fact's `cwd`, not to a `GIT_DIR` that happens to be exported in
 * the agent's shell; otherwise the same fact could validate differently in two
 * processes.
 *
 * @returns {NodeJS.ProcessEnv} copied environment
 */
function cleanGitEnvironment() {
  const env = { ...process.env }
  for (const key of REPOSITORY_OVERRIDE_ENV) delete env[key]
  return env
}

/**
 * Default Git runner factory: one `execFileSync('git', ['-C', cwd, ...args])`
 * per call, with a hard timeout and no shell. stdin and stderr are ignored (a
 * credential prompt can neither read nor hang the turn); stdout is the only
 * captured stream, and repository/environment problems are reported as `null`
 * (unknown) rather than parsed from stderr.
 *
 * @param {string} cwd repository working directory
 * @returns {(args: string[]) => ({ok: boolean, stdout: Buffer|string, stderr: Buffer|string, code: number|null}|null)}
 *   `null` means git could not be executed at all (missing binary, timeout,
 *   spawn failure) — callers map it to `unknown`.
 */
export function createGitRunner(cwd) {
  const workdir = typeof cwd === 'string' && cwd ? cwd : process.cwd()
  return (args) => {
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) return null
    try {
      const stdout = execFileSync('git', ['-C', workdir, ...args], {
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 16 * 1024 * 1024,
        env: cleanGitEnvironment(),
      })
      return { ok: true, stdout, stderr: '', code: 0 }
    } catch (error) {
      const code = typeof error?.status === 'number' ? error.status : null
      // ENOENT/EACCES: no git binary. ETIMEDOUT/signal: the process was killed
      // at the ceiling. Neither says anything about the evidence.
      if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM'
        || error?.code === 'ETIMEDOUT' || error?.signal) {
        return null
      }
      if (code === null) return null
      return {
        ok: false,
        stdout: error?.stdout ?? '',
        stderr: error?.stderr ?? String(error?.message ?? ''),
        code,
      }
    }
  }
}

/** Decode captured stdout as UTF-8 text (Buffer from execFileSync or a string). */
function stdoutText(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  if (value === null || value === undefined) return ''
  return String(value)
}

/** Decode captured stdout as raw bytes, so content hashing is binary-safe. */
function stdoutBytes(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  return Buffer.alloc(0)
}

/** First non-empty line of a stderr buffer, bounded for a journal detail. */
function firstLine(value) {
  const text = stdoutText(value)
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim()) ?? ''
  const trimmed = line.trim()
  return trimmed.length > MAX_STDERR_CHARS ? `${trimmed.slice(0, MAX_STDERR_CHARS)}…` : trimmed
}

/**
 * Discover the repository for `cwd` without spawning git. The default runner
 * pipes stdout and ignores stderr (a credential prompt must never be reachable),
 * so an exit status alone cannot tell "not a repository" apart from "no such
 * commit". This pure-FS pre-check makes that distinction: a missing/unsupported
 * repository layout is `unknown`, a missing object is `fail`.
 *
 * Callers that inject their own `context.git` runner opt out of this check: the
 * runner is responsible for reporting its own environment (by returning `null`).
 *
 * @param {string} cwd
 * @returns {{root: string, gitDir: string, commonDir: string}|null}
 */
function discoverRepository(cwd) {
  try {
    return resolveGitDirs(cwd, {})
  } catch {
    return null
  }
}

/** Run one git invocation; a runner that throws is "unknown", not a crash. */
function runGit(runner, args) {
  try {
    return runner(args)
  } catch {
    return null
  }
}

/**
 * Classify a runner outcome into `ok`, `failed` (assertion false) or
 * `unavailable` (environment could not answer).
 *
 * @param {object|null|undefined} outcome
 * @returns {{kind: 'ok'|'failed'|'unavailable', reason?: string}}
 */
function classifyOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') {
    return { kind: 'unavailable', reason: 'git is unavailable (missing binary, spawn failure or timeout)' }
  }
  if (outcome.ok === true) return { kind: 'ok' }
  const stderr = firstLine(outcome.stderr)
  if (stderr && ENVIRONMENT_ERROR_RE.test(stderr)) {
    return { kind: 'unavailable', reason: `git environment error: ${stderr}` }
  }
  if (typeof outcome.code === 'number') {
    return { kind: 'failed', reason: stderr || `git exited with status ${outcome.code}` }
  }
  return { kind: 'unavailable', reason: 'git runner returned no exit status' }
}

/**
 * Normalise a repo-relative evidence path and reject anything that could escape
 * the repository. Accepts `\` as a separator (a Windows-style stored path still
 * verifies on POSIX) and normalises to `/`, matching Git's path format.
 *
 * @param {unknown} uri
 * @returns {{path?: string, error?: string}}
 */
function normalizeRepoPath(uri) {
  const raw = typeof uri === 'string' ? uri.trim() : ''
  if (raw === '') return { path: '' }
  if (CONTROL_CHARS_RE.test(raw)) return { error: 'path contains control characters' }
  const unified = raw.replace(/\\/g, '/')
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    return { error: 'absolute paths are not allowed in evidence refs' }
  }
  const segments = []
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return { error: 'path traversal ("..") is not allowed in evidence refs' }
    segments.push(segment)
  }
  if (segments.length === 0) return { error: 'evidence path is empty after normalisation' }
  return { path: segments.join('/') }
}

/** True when a `ls-tree -z` record list contains the path or a child of it. */
function treeContainsPath(listing, path) {
  for (const record of listing.split('\u0000')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const name = record.slice(tab + 1)
    if (name === path || name.startsWith(`${path}/`)) return true
  }
  return false
}

/**
 * Method label describing which assertions were supplied. Stable labels matter
 * for coverage reports and for telling a commit-only claim apart from a
 * path+hash claim in a journal row.
 */
function methodFor({ hasPath, hasHash }) {
  const parts = ['commit']
  if (hasPath) parts.push('path')
  if (hasHash) parts.push('content-hash')
  return `git-${parts.join('-')}`
}

/**
 * Validate one Git evidence ref. Errors are captured as statuses; this function
 * does not throw.
 *
 * @param {object} ref EvidenceRef
 * @param {object|undefined} context ValidationContext
 * @returns {{status: string, method: string, details?: object}}
 */
function validateGitRef(ref, context) {
  const commitSha = typeof ref.commitSha === 'string' ? ref.commitSha.trim() : ''
  if (!COMMIT_SHA_RE.test(commitSha)) {
    return {
      status: 'fail',
      method: 'git-commit',
      details: {
        reason: 'commitSha must be a 7-64 character hex Git object name',
        commitSha: commitSha || null,
      },
    }
  }

  const cwd = context && typeof context.cwd === 'string' && context.cwd ? context.cwd : null
  if (!cwd) {
    return {
      status: 'unknown',
      method: 'git-commit',
      details: { reason: 'no cwd in validation context; cannot inspect a Git repository' },
    }
  }

  const pathInfo = normalizeRepoPath(ref.uri)
  if (pathInfo.error) {
    return {
      status: 'fail',
      method: 'git-path',
      details: { reason: pathInfo.error, uri: typeof ref.uri === 'string' ? ref.uri : '' },
    }
  }
  const path = pathInfo.path
  if (ref.type === 'source-code' && !path) {
    // A source-code claim with no path says "some code in this commit"; there is
    // no way to tell which code, so it must stay unverified rather than pass on
    // commit existence alone.
    return {
      status: 'unknown',
      method: 'git-commit',
      details: { reason: 'source-code evidence needs a repo-relative uri path to verify', commitSha },
    }
  }

  const rawHash = ref.contentHash
  const hasHash = rawHash !== undefined && rawHash !== null && rawHash !== ''
  let storedHash = null
  if (hasHash) {
    if (typeof rawHash !== 'string' || !SHA256_RE.test(rawHash.trim())) {
      return {
        status: 'unknown',
        method: methodFor({ hasPath: Boolean(path), hasHash: true }),
        details: { reason: 'invalid stored contentHash (expected 64 hex characters)', commitSha },
      }
    }
    storedHash = rawHash.trim().toLowerCase()
    if (!path) {
      return {
        status: 'unknown',
        method: methodFor({ hasPath: false, hasHash: true }),
        details: { reason: 'contentHash requires a uri path to identify the Git blob', commitSha },
      }
    }
  }

  const method = methodFor({ hasPath: Boolean(path), hasHash })
  const details = { commitSha }
  if (path) details.path = path
  const injectedRunner = typeof context?.git === 'function'
  let runner
  if (injectedRunner) {
    runner = context.git
  } else {
    const repository = discoverRepository(cwd)
    if (!repository) {
      return {
        status: 'unknown',
        method,
        details: { ...details, reason: `not a git repository (or an unsupported repository layout): ${cwd}` },
      }
    }
    const fsCheck = readGitPathAtCommitFs(repository, commitSha, path, {
      readBlob: Boolean(storedHash),
      env: {},
    })
    if (fsCheck !== null) {
      if (!fsCheck.found) {
        return { status: 'fail', method, details: { ...details, reason: 'path not found at the commit' } }
      }
      if (storedHash) {
        const actualHash = createHash('sha256').update(fsCheck.blob).digest('hex')
        if (actualHash !== storedHash) {
          return {
            status: 'fail',
            method,
            details: { ...details, reason: 'content hash mismatch', expected: storedHash, actual: actualHash },
          }
        }
      }
      return { status: 'pass', method, details }
    }
    // `-C <repo root>` (not the raw cwd) makes `ls-tree -- <path>` and
    // `show <sha>:<path>` agree that evidence paths are repository-root-relative.
    // With `-C cwd` a session started in a subdirectory would silently look for
    // `subdir/lib/x.js` in ls-tree but `lib/x.js` in show.
    runner = createGitRunner(repository.root)
  }

  // 1. Commit exists and resolves to a commit object (annotated tags peeled).
  const commitOutcome = classifyOutcome(runGit(runner, ['cat-file', '-e', `${commitSha}^{commit}`]))
  if (commitOutcome.kind === 'unavailable') {
    return { status: 'unknown', method, details: { ...details, reason: commitOutcome.reason } }
  }
  if (commitOutcome.kind === 'failed') {
    return {
      status: 'fail',
      method,
      details: { ...details, reason: `commit not found or not a commit: ${commitOutcome.reason}` },
    }
  }

  // 2. Optional path assertion.
  if (path) {
    const treeRaw = runGit(runner, ['ls-tree', '-z', commitSha, '--', path])
    const treeOutcome = classifyOutcome(treeRaw)
    if (treeOutcome.kind === 'unavailable') {
      return { status: 'unknown', method, details: { ...details, reason: treeOutcome.reason } }
    }
    if (treeOutcome.kind === 'failed') {
      return {
        status: 'fail',
        method,
        details: { ...details, reason: `could not read the tree at the commit: ${treeOutcome.reason}` },
      }
    }
    if (!treeContainsPath(stdoutText(treeRaw?.stdout), path)) {
      return { status: 'fail', method, details: { ...details, reason: 'path not found at the commit' } }
    }
  }

  // 3. Optional content-hash assertion: hash of the exact blob bytes.
  if (storedHash) {
    const showRaw = runGit(runner, ['show', `${commitSha}:${path}`])
    const showOutcome = classifyOutcome(showRaw)
    if (showOutcome.kind === 'unavailable') {
      return { status: 'unknown', method, details: { ...details, reason: showOutcome.reason } }
    }
    if (showOutcome.kind === 'failed') {
      return {
        status: 'fail',
        method,
        details: { ...details, reason: `could not read the blob at the commit: ${showOutcome.reason}` },
      }
    }
    const actualHash = createHash('sha256').update(stdoutBytes(showRaw?.stdout)).digest('hex')
    if (actualHash !== storedHash) {
      return {
        status: 'fail',
        method,
        details: { ...details, reason: 'content hash mismatch', expected: storedHash, actual: actualHash },
      }
    }
  }

  return { status: 'pass', method, details }
}

/**
 * Create the Git validator.
 *
 * Supports facts with at least one `git-diff`/`source-code` ref carrying a
 * non-empty `commitSha`. When called with a multi-ref fact (outside the
 * registry's one-ref scoping) it verifies each supported ref and merges with
 * fail > unknown > pass precedence.
 *
 * @returns {{id: string, supports: Function, validate: Function}}
 */
export function createGitValidator() {
  const supportsRef = (ref) => (
    Boolean(ref) && typeof ref === 'object'
    && GIT_EVIDENCE_TYPES.includes(ref.type)
    && typeof ref.commitSha === 'string'
    && ref.commitSha.trim() !== ''
  )

  return createValidator({
    id: GIT_VALIDATOR_ID,
    supports(fact) {
      const refs = Array.isArray(fact?.evidenceRefs) ? fact.evidenceRefs : []
      return refs.some(supportsRef)
    },
    async validate(fact, context) {
      try {
        const refs = Array.isArray(fact?.evidenceRefs) ? fact.evidenceRefs : []
        const supported = refs.filter(supportsRef)
        if (supported.length === 0) {
          return {
            status: 'unknown',
            method: 'git-evidence',
            details: { reason: 'no git evidence ref with a commitSha' },
          }
        }
        return combineValidationResults(supported.map((ref) => validateGitRef(ref, context || {})))
      } catch (error) {
        // Defensive only: validateGitRef catches its own I/O failures. A throw
        // here must still become data, never an exception.
        return {
          status: 'unknown',
          method: 'git-evidence',
          details: { reason: `git validator failed: ${String(error?.message ?? error).slice(0, 200)}` },
        }
      }
    },
  })
}

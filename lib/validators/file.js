/**
 * Workspace file evidence validator (`id: 'file'`).
 *
 * Validates `source-code` and `config-value` refs that are pinned to the
 * current working tree by content hash. It is the at-rest counterpart to the
 * Git validator: a `commitSha` pins evidence to history (Git owns it), while a
 * repo-relative `uri` + `contentHash` pins evidence to a file on disk.
 *
 * Trust model:
 *   - The stored `contentHash` is the only proof of content. Validation hashes
 *     the file now and compares. A missing hash is `unknown` ("no stored hash"),
 *     never `pass`: reading a file proves nothing about what it said before.
 *   - Paths are untrusted input. Absolute paths, drive/UNC paths, control
 *     characters and `..` segments are rejected, and the resolved file is
 *     `realpath`-checked to stay inside the validation `cwd`. That stops both
 *     `../../etc/passwd` and a symlink inside the repository pointing at a file
 *     outside it. The containment check happens before any hash is computed.
 *   - Files above `context.maxFileBytes` (default 5 MB) fail instead of being
 *     read: a fact must not turn validation into unbounded IO/memory.
 *   - Byte-level hashing is binary-safe (streaming sha256), so config/source
 *     files with unusual encodings hash deterministically across Node versions
 *     and operating systems. Evidence paths use POSIX separators; backslashes
 *     are accepted as separators for cross-OS facts.
 *
 * What it does not do: it does not inspect imports, symbols or diffs, and it
 * cannot distinguish a legitimate file change from a stale fact. A mismatched
 * hash is `fail` — the Fact Registry decides what to do with failed evidence.
 * There is also no TOCTOU defence: the file could be replaced between the
 * containment check and the hash. This is an advisory evidence check for a
 * cooperative local workspace, not a security boundary against a process that is
 * concurrently rewriting the tree.
 */

import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'

import {
  DEFAULT_MAX_FILE_BYTES,
  combineValidationResults,
  createValidator,
} from './registry.js'

/** Stable validator id (`EvidenceRef.validatorId` / coverage attribution). */
export const FILE_VALIDATOR_ID = 'file'

/** Evidence types this validator owns (when not Git-pinned). */
export const FILE_EVIDENCE_TYPES = Object.freeze(['source-code', 'config-value'])

const SHA256_RE = /^[0-9a-f]{64}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const HASH_CHUNK_BYTES = 64 * 1024

/**
 * Default `hashFile`: streaming SHA-256 of a file's bytes. Not reading the whole
 * file into memory matters because `maxFileBytes` is caller-controlled and a
 * large ceiling must not become an allocation the validator trusts.
 *
 * @param {string} filePath absolute path to an existing regular file
 * @returns {string} lowercase 64-char hex digest
 */
export function hashFileSha256(filePath) {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    let bytesRead
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/** Apply `context.maxFileBytes` with the documented default and a positive guard. */
function maxFileBytesOf(context) {
  const raw = Number(context?.maxFileBytes)
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_MAX_FILE_BYTES
}

/**
 * Normalise a workspace-relative evidence path to POSIX separators and reject
 * every form that can address something outside the workspace lexically.
 *
 * @param {unknown} uri
 * @returns {{path?: string, error?: string}}
 */
function normalizeWorkspacePath(uri) {
  if (typeof uri !== 'string' || uri.trim() === '') {
    return { error: 'file evidence needs a non-empty repo-relative uri' }
  }
  const raw = uri.trim()
  if (CONTROL_CHARS_RE.test(raw)) return { error: 'path contains control characters' }
  const unified = raw.replace(/\\/g, '/')
  if (isAbsolute(raw) || unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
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

/** Real path, or null when the path cannot be resolved. */
function realpathOrNull(target) {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

/**
 * Compute the content hash with caller-injectable I/O, in precedence order:
 * `context.hashFile(path)`, `context.readFile(path)`, then the streaming default.
 * The injected path is the already-contained real path, so a fake hash function
 * cannot be handed something outside the workspace.
 *
 * @param {string} targetReal absolute real path of a regular file
 * @param {object|undefined} context
 * @returns {Promise<string>} hash as returned by the provider (normalised by caller)
 */
async function computeContentHash(targetReal, context) {
  if (typeof context?.hashFile === 'function') {
    const produced = await context.hashFile(targetReal)
    if (typeof produced === 'string') return produced.trim().toLowerCase()
    if (Buffer.isBuffer(produced)) return produced.toString('hex').toLowerCase()
    if (produced instanceof Uint8Array) return Buffer.from(produced).toString('hex').toLowerCase()
    return ''
  }
  if (typeof context?.readFile === 'function') {
    const content = await context.readFile(targetReal)
    if (content === undefined || content === null) throw new Error('readFile returned no content')
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    return createHash('sha256').update(bytes).digest('hex')
  }
  return hashFileSha256(targetReal)
}

/**
 * Validate one workspace evidence ref. Returns a status, never throws.
 *
 * @param {object} ref EvidenceRef
 * @param {object|undefined} context ValidationContext
 * @returns {Promise<{status: string, method: string, details?: object}>}
 */
async function validateFileRef(ref, context) {
  const pathInfo = normalizeWorkspacePath(ref.uri)
  if (pathInfo.error) {
    return {
      status: 'fail',
      method: 'file-path',
      details: {
        reason: pathInfo.error,
        uri: typeof ref.uri === 'string' ? ref.uri : String(ref.uri ?? ''),
      },
    }
  }
  const evidencePath = pathInfo.path

  const cwd = context && typeof context.cwd === 'string' && context.cwd ? context.cwd : null
  if (!cwd) {
    return {
      status: 'unknown',
      method: 'file-exists',
      details: { reason: 'no cwd in validation context; cannot resolve workspace files', path: evidencePath },
    }
  }

  // Resolve the workspace root once. If the cwd itself is a symlink (macOS
  // `/tmp` under `/private/tmp`), comparing real paths on both sides keeps the
  // containment check correct instead of producing false escapes.
  const cwdResolved = resolve(cwd)
  const cwdReal = realpathOrNull(cwdResolved)
  if (!cwdReal) {
    return {
      status: 'unknown',
      method: 'file-exists',
      details: { reason: 'validation cwd is not accessible', path: evidencePath },
    }
  }

  const target = resolve(cwdResolved, evidencePath)
  const lexicalRelative = relative(cwdResolved, target)
  if (lexicalRelative === '' || lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative)) {
    return {
      status: 'fail',
      method: 'file-path',
      details: { reason: 'path escapes the workspace', path: evidencePath },
    }
  }

  let targetReal
  try {
    targetReal = realpathSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return {
        status: 'fail',
        method: 'file-exists',
        details: { reason: 'file not found', path: evidencePath },
      }
    }
    return {
      status: 'unknown',
      method: 'file-exists',
      details: { reason: `file not accessible: ${error?.code ?? 'unknown error'}`, path: evidencePath },
    }
  }

  const realRelative = relative(cwdReal, targetReal)
  if (realRelative === '' || realRelative.startsWith('..') || isAbsolute(realRelative)) {
    return {
      status: 'fail',
      method: 'file-containment',
      details: { reason: 'symlink escapes the workspace', path: evidencePath },
    }
  }

  let stats
  try {
    stats = statSync(targetReal)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return {
        status: 'fail',
        method: 'file-exists',
        details: { reason: 'file not found', path: evidencePath },
      }
    }
    return {
      status: 'unknown',
      method: 'file-exists',
      details: { reason: `file not accessible: ${error?.code ?? 'unknown error'}`, path: evidencePath },
    }
  }
  if (!stats.isFile()) {
    return {
      status: 'fail',
      method: 'file-exists',
      details: { reason: 'path is not a regular file', path: evidencePath },
    }
  }

  const maxFileBytes = maxFileBytesOf(context)
  if (stats.size > maxFileBytes) {
    return {
      status: 'fail',
      method: 'file-size',
      details: {
        reason: `file exceeds maxFileBytes (${stats.size} > ${maxFileBytes})`,
        path: evidencePath,
        size: stats.size,
        maxFileBytes,
      },
    }
  }

  const rawHash = ref.contentHash
  const hasHash = rawHash !== undefined && rawHash !== null && rawHash !== ''
  if (!hasHash) {
    return {
      status: 'unknown',
      method: 'file-content-hash',
      details: { reason: 'no stored hash', path: evidencePath, size: stats.size },
    }
  }
  if (typeof rawHash !== 'string' || !SHA256_RE.test(rawHash.trim())) {
    return {
      status: 'unknown',
      method: 'file-content-hash',
      details: { reason: 'invalid stored contentHash (expected 64 hex characters)', path: evidencePath },
    }
  }
  const storedHash = rawHash.trim().toLowerCase()

  let actualHash
  try {
    actualHash = await computeContentHash(targetReal, context)
  } catch (error) {
    return {
      status: 'unknown',
      method: 'file-content-hash',
      details: {
        reason: `could not hash file: ${String(error?.message ?? error).slice(0, 200)}`,
        path: evidencePath,
      },
    }
  }
  if (typeof actualHash !== 'string' || !SHA256_RE.test(actualHash)) {
    return {
      status: 'unknown',
      method: 'file-content-hash',
      details: { reason: 'hash function returned an invalid sha256 digest', path: evidencePath },
    }
  }
  if (actualHash !== storedHash) {
    return {
      status: 'fail',
      method: 'file-content-hash',
      details: {
        reason: 'content hash mismatch',
        path: evidencePath,
        size: stats.size,
        expected: storedHash,
        actual: actualHash,
      },
    }
  }
  return {
    status: 'pass',
    method: 'file-content-hash',
    details: { path: evidencePath, size: stats.size, contentHash: actualHash },
  }
}

/**
 * Create the workspace file validator.
 *
 * Supports `source-code`/`config-value` refs with a non-empty `uri` and no
 * `commitSha`. A commit-pinned ref is intentionally left to the Git validator:
 * checking it against the working tree as well would fail normal, legitimate
 * drift after the recorded commit and would make history-pinned evidence look
 * broken.
 *
 * @returns {{id: string, supports: Function, validate: Function}}
 */
export function createFileValidator() {
  const supportsRef = (ref) => {
    if (!ref || typeof ref !== 'object') return false
    if (!FILE_EVIDENCE_TYPES.includes(ref.type)) return false
    if (typeof ref.uri !== 'string' || ref.uri.trim() === '') return false
    const pinnedToCommit = typeof ref.commitSha === 'string' && ref.commitSha.trim() !== ''
    return !pinnedToCommit
  }

  return createValidator({
    id: FILE_VALIDATOR_ID,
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
            method: 'file-evidence',
            details: { reason: 'no workspace file evidence ref (source-code/config-value without commitSha)' },
          }
        }
        const results = []
        for (const ref of supported) {
          results.push(await validateFileRef(ref, context || {}))
        }
        return combineValidationResults(results)
      } catch (error) {
        return {
          status: 'unknown',
          method: 'file-evidence',
          details: { reason: `file validator failed: ${String(error?.message ?? error).slice(0, 200)}` },
        }
      }
    },
  })
}

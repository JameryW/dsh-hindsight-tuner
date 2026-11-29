/**
 * On-disk storage for strict MemorySnapshot files.
 *
 * A snapshot file is evidence: if it is half-written, truncated, or edited after
 * capture, verification against it is meaningless. The store therefore does two
 * things and nothing else:
 *
 * - write atomically: create the parent directory, write a uniquely named temp
 *   file in the same directory, then rename over the target. A crash leaves the
 *   previous file intact instead of a truncated JSON document, and a trailing
 *   newline keeps `git diff` and POSIX text tools happy. (Same pattern as
 *   `writeFingerprint()` in eval/bank.mjs, which predates this module.)
 *
 * - read strictly: parse JSON, validate the manifest shape, and recompute the
 *   root digest. A file with an unknown schema, a truncated write, a reordered
 *   page list, or an edited hash is rejected with an actionable message that
 *   says what to do (re-capture), never silently accepted as evidence.
 *
 * No HTTP lives here, and no page bodies are stored: a manifest is hashes and
 * metadata only. Tests write snapshots under a temporary directory.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { SnapshotError, validateManifest } from './manifest.js'

export { SnapshotError }

let tempCounter = 0

function clip(text, limit = 240) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

/**
 * Atomically write a strict snapshot (pretty JSON, trailing newline).
 *
 * The manifest is validated *before* touching the disk, so a broken object can
 * never replace a good file. Returns the resolved target path, matching
 * `writeFingerprint()` so callers can report it directly.
 *
 * @param {string} file destination path (parent directories are created)
 * @param {object} snapshot manifest (may carry extra envelope fields)
 * @returns {string} the resolved path written
 */
export function writeSnapshot(file, snapshot) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new TypeError('writeSnapshot requires a file path')
  }
  validateManifest(snapshot, { context: 'writeSnapshot' })
  const target = resolve(file)
  mkdirSync(dirname(target), { recursive: true })
  tempCounter += 1
  const temp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${tempCounter}`
  try {
    writeFileSync(temp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    renameSync(temp, target)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // The original write error is the meaningful one.
    }
    throw new SnapshotError(`cannot write memory snapshot ${target}: ${clip(error && error.message)}`, {
      cause: error,
    })
  }
  return target
}

/**
 * Read and strictly validate a snapshot file.
 *
 * The returned object has the same shape as the file (extra envelope fields are
 * preserved) but has passed `validateManifest()`, including the root-digest
 * check, so `diffSnapshots()` and `inspectSnapshot()` can consume it directly.
 *
 * @param {string} file
 * @returns {object} the validated manifest
 */
export function readSnapshot(file) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new TypeError('readSnapshot requires a file path')
  }
  const target = resolve(file)
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch (error) {
    throw new SnapshotError(`cannot read memory snapshot ${target}: ${clip(error && error.message)}`, {
      cause: error,
    })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new SnapshotError(
      `memory snapshot ${target} is not valid JSON (truncated or corrupt file): ${clip(error && error.message)}; ` +
        're-capture it with the snapshot create command',
      { cause: error },
    )
  }
  try {
    validateManifest(parsed, { context: `memory snapshot ${target}` })
  } catch (error) {
    if (error instanceof SnapshotError) throw error
    throw new SnapshotError(`memory snapshot ${target} is invalid: ${clip(error && error.message)}`, {
      cause: error,
    })
  }
  return parsed
}

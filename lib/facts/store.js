/**
 * Durable, lock-protected storage for the Fact Registry.
 *
 * The registry is *evidence*: a turn may cite a fact, a later validator may
 * quarantine it, and a release report may claim it was verified. Losing a write
 * or silently replacing a corrupt file therefore destroys trust in every fact,
 * not just the affected one. This module is deliberately small and defensive:
 *
 * - One JSON file (`<dir>/facts.json`, schema `fact-registry@1`) holding every
 *   fact and the store revision. A single file keeps load/mutate atomic without
 *   a database dependency.
 * - Atomic writes: temp file in the same directory, fsync, then rename over the
 *   target. A crash leaves the previous file intact, never a truncated one.
 * - A sidecar lock (`facts.json.lock`) serialises read-modify-write across
 *   processes. It records `<pid>:<start-ticks>:<token>`; a lock naming a dead
 *   pid, a recycled pid (start time mismatch, Linux) or a lock older than its
 *   absolute lifetime is reclaimed. A lock naming a live process is waited for
 *   up to `LOCK_TIMEOUT_MS` and then reported with an actionable message —
 *   deleting a live writer's lock would interleave two writes.
 * - Optimistic concurrency: `save(state, { expectedRevision })` and
 *   `mutate(fn, { expectedRevision })` reject a stale expectation with
 *   `FactConflictError.currentRevision`, so two agents editing the registry
 *   cannot silently overwrite each other.
 * - Corruption is a first-class error. A missing file is an empty registry; a
 *   file that is not valid JSON, has the wrong schema, an impossible revision
 *   or an invalid record raises `FactStoreError` naming the path and the repair
 *   step. `mutate()` never overwrites such a file. An explicit
 *   `save(state, { recover: true })` is the documented recovery path, because
 *   only the caller can decide whether to keep the corrupt bytes.
 *
 * Everything is synchronous on purpose: callers are commands, tool handlers and
 * startup hooks; each critical section is one small file write. Asynchronous
 * work (validators, Git) happens *before* `mutate()` is called, never while the
 * lock is held.
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { tunerDir } from '../config-file.js'
import {
  FACT_REGISTRY_SCHEMA,
  FactConflictError,
  FactError,
  FactLimitError,
  FactValidationError,
  MAX_FACTS,
  MAX_STORE_BYTES,
  validateFactRecord,
} from './model.js'

/**
 * Store-level failure: I/O, corruption, lock contention.
 *
 * `kind` distinguishes `'corrupt'` (repair the file), `'io'` (permissions,
 * disk) and `'locked'` (another writer), because the repair instructions differ
 * and a CLI must not print "invalid JSON" for a permission problem.
 */
export class FactStoreError extends FactError {
  /**
   * @param {string} message
   * @param {{kind?: 'corrupt'|'io'|'locked', path?: string|null, cause?: unknown}} [options]
   */
  constructor(message, options = {}) {
    super(message, { code: 'FACT_STORE', cause: options.cause })
    this.name = 'FactStoreError'
    this.kind = options.kind ?? 'io'
    this.path = options.path ?? null
  }
}

const LOCK_STALE_MS = 15_000
const LOCK_TIMEOUT_MS = 5_000
// Absolute lock lifetime: a real registry write takes milliseconds, so a lock
// older than this is abandoned even if its pid still looks alive (recycled).
const LOCK_MAX_AGE_MS = 60_000
// Temp files younger than this may belong to a live writer inside atomicWrite.
const TEMP_STALE_MS = 60_000
const LOCKED_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * Directory holding the registry. Tests and eval runs override it with
 * `HINDSIGHT_TUNER_FACT_DIR`; the default is this plugin's storage directory,
 * never a user's home directly.
 *
 * @returns {string} absolute directory path (not created until a write)
 */
export function factDir() {
  const override = typeof process.env.HINDSIGHT_TUNER_FACT_DIR === 'string'
    ? process.env.HINDSIGHT_TUNER_FACT_DIR.trim()
    : ''
  return override ? resolve(override) : join(tunerDir(), 'facts')
}

/** Registry file path inside a directory (exposed for diagnostics/tests). */
export function factStorePath(dir = factDir()) {
  return join(dir, 'facts.json')
}

function emptyState() {
  return {
    schema: FACT_REGISTRY_SCHEMA,
    revision: 0,
    updatedAt: null,
    facts: {},
  }
}

/** Fast recursive deep-clone for JSON-only records and registry states. */
export function cloneJson(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const len = value.length
    const out = new Array(len)
    for (let i = 0; i < len; i += 1) out[i] = cloneJson(value[i])
    return out
  }
  const out = {}
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    out[key] = cloneJson(value[key])
  }
  return out
}

export const DETACHED_FACT_STORE = Symbol('dsh-hindsight-tuner.detached-fact-store')
export const GET_FACT_FAST = Symbol('dsh-hindsight-tuner.get-fact-fast')

function clip(text, limit = 240) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // A host without SharedArrayBuffer retries without pausing.
  }
}

function processStartTicks(pid) {
  if (process.platform !== 'linux') return null
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ticks = Number(fields[19])
    return Number.isFinite(ticks) ? ticks : null
  } catch {
    return null
  }
}

/** Whether a pid exists. Unknown answers (EPERM) count as alive, never stale. */
function processAlive(pid) {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

function readLockFile(lockPath) {
  try {
    return readFileSync(lockPath, 'utf8')
  } catch {
    return null
  }
}

function isSymlink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function pathExists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function lockOlderThan(lockPath, ageMs) {
  try {
    // lstat: a symlink planted at the lock path must not borrow the target's
    // fresh mtime and keep an abandoned lock "alive".
    const info = lstatSync(lockPath)
    if (info.isSymbolicLink()) return true
    return Date.now() - info.mtimeMs > ageMs
  } catch {
    return false
  }
}

/**
 * A lock is abandoned when its recorded process is gone, when the pid now
 * belongs to a different process (Linux start-time check, where pid recycling is
 * common in containers), or when it has exceeded its absolute lifetime.
 */
function lockIsAbandoned(lockPath, content, { staleMs, maxAgeMs }) {
  const parts = String(content ?? '').split(':')
  const pid = Number.parseInt(parts[0], 10)
  if (!Number.isInteger(pid) || pid <= 0) return lockOlderThan(lockPath, staleMs)
  if (!processAlive(pid)) return true
  const recorded = parts.length >= 3 ? Number(parts[1]) : null
  const current = processStartTicks(pid)
  if (Number.isFinite(recorded) && recorded > 0 && current !== null && current !== recorded) return true
  return lockOlderThan(lockPath, maxAgeMs)
}

/**
 * Serialise read-modify-write with a sidecar lock.
 *
 * Mirrors the conventions of `lib/config-file.js` `withLock` but is implemented
 * locally: the fact store has different bounds and must not depend on the
 * config writer's internals. Synchronous by design (see the module comment).
 */
function withLock(target, options, callback) {
  mkdirSync(dirname(target), { recursive: true })
  const lockPath = `${target}.lock`
  const deadline = Date.now() + options.timeoutMs
  const token = `${process.pid}:${processStartTicks(process.pid) ?? 0}:${randomUUID()}`
  let handle = null

  while (handle === null) {
    try {
      handle = openSync(lockPath, 'wx')
      try {
        writeSync(handle, token)
      } catch {
        // Identification only: creating the lock path already excludes writers.
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new FactStoreError(`cannot create fact registry lock ${lockPath}: ${clip(error?.message ?? error)}`, {
          kind: 'io',
          path: lockPath,
          cause: error,
        })
      }
    }

    let reclaimed = false
    const symlinkLock = isSymlink(lockPath)
    const observed = symlinkLock ? null : readLockFile(lockPath)
    if (symlinkLock || (observed !== null && lockIsAbandoned(lockPath, observed, options))) {
      // Move the abandoned lock aside atomically, then confirm it is the one we
      // judged abandoned: a live writer may have replaced it, in which case it
      // is restored instead of being deleted.
      const aside = `${lockPath}.stale-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`
      try {
        renameSync(lockPath, aside)
        reclaimed = symlinkLock ? isSymlink(aside) : readLockFile(aside) === observed
      } catch {
        reclaimed = false
      }
      if (!reclaimed) {
        for (let attempt = 0; attempt < 8 && pathExists(aside) && !pathExists(lockPath); attempt += 1) {
          try {
            renameSync(aside, lockPath)
            break
          } catch {
            sleepSync(5)
          }
        }
      }
      try {
        unlinkSync(aside)
      } catch {
        // Restored (live writer) or already gone: nothing to clean up.
      }
    }
    if (Date.now() > deadline) {
      throw new FactStoreError(
        `another process is writing ${target}; if that process is gone, remove ${lockPath} and retry`,
        { kind: 'locked', path: lockPath },
      )
    }
    if (reclaimed) continue
    sleepSync(30)
  }

  try {
    return callback()
  } finally {
    try {
      closeSync(handle)
    } catch {
      // Already closed.
    }
    try {
      // Delete only our own lock: after a stale takeover this path belongs to
      // the next writer.
      if (readLockFile(lockPath) === token) unlinkSync(lockPath)
    } catch {
      // Already removed or owned by someone else.
    }
  }
}

/**
 * Remove temp files a crashed writer left behind. Best effort only: housekeeping
 * must never fail a read or write. Files younger than `TEMP_STALE_MS` may belong
 * to a live writer inside `atomicWrite`.
 */
function sweepStaleTemps(file) {
  const dir = dirname(file)
  const base = basename(file)
  const prefixes = [`${base}.tmp-`, `${base}.lock.stale-`]
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  const now = Date.now()
  let removed = 0
  for (const name of names) {
    if (!prefixes.some((prefix) => name.startsWith(prefix))) continue
    const temporary = join(dir, name)
    try {
      if (now - lstatSync(temporary).mtimeMs < TEMP_STALE_MS) continue
      if (isSymlink(temporary)) {
        unlinkSync(temporary)
        removed += 1
        continue
      }
      unlinkSync(temporary)
      removed += 1
    } catch {
      // A live writer may have renamed or removed it between the two calls.
    }
  }
  return removed
}

function serialize(state) {
  // Pretty JSON keeps the registry reviewable in diffs; the trailing newline
  // matches the plugin's other state files.
  return `${JSON.stringify(state, null, 2)}\n`
}

let tempCounter = 0

function atomicWrite(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}-${tempCounter}`
  tempCounter += 1
  const payload = typeof content === 'string' ? content : serialize(content)
  try {
    writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 })
    try {
      const handle = openSync(temporary, 'r+')
      try {
        fsyncSync(handle)
      } finally {
        closeSync(handle)
      }
    } catch {
      // fsync is best effort (some filesystems reject it); the rename below is
      // still atomic, which is the property that matters.
    }
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // Nothing to clean up.
    }
    throw new FactStoreError(`cannot write fact registry ${file}: ${clip(error?.message ?? error)}`, {
      kind: 'io',
      path: file,
      cause: error,
    })
  }

  let lastError = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(temporary, file)
      return
    } catch (error) {
      lastError = error
      if (!LOCKED_CODES.has(error?.code)) break
      // Editors/antivirus can hold the target briefly on Windows.
      sleepSync(15 * (attempt + 1))
    }
  }
  try {
    unlinkSync(temporary)
  } catch {
    // Keep the rename error.
  }
  throw new FactStoreError(`cannot replace fact registry ${file}: ${clip(lastError?.message ?? lastError)}`, {
    kind: 'io',
    path: file,
    cause: lastError,
  })
}

/**
 * Validate the *content* of a state object before it is written.
 *
 * Bounds are enforced here rather than in the registry so no code path (a future
 * command, a migration script) can persist an unbounded registry. `maxBytes`
 * covers the serialised pretty-printed file, which is what actually grows on
 * disk and what a reader must parse.
 */
function assertStateBounds(state, options) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new FactValidationError('fact registry state must be an object')
  }
  if (state.facts === null || typeof state.facts !== 'object' || Array.isArray(state.facts)) {
    throw new FactValidationError('fact registry state.facts must be an object')
  }
  const entries = Object.entries(state.facts)
  if (entries.length > options.maxFacts) {
    throw new FactLimitError(
      `fact registry is full (${entries.length} facts, limit ${options.maxFacts}); prune or reconcile facts before adding`,
      { limit: options.maxFacts, actual: entries.length },
    )
  }
  for (const [key, record] of entries) {
    const validation = validateFactRecord(record)
    if (!validation.ok) {
      throw new FactValidationError(
        `refusing to persist fact ${key}: ${validation.issues.join('; ')}`,
        validation.issues,
      )
    }
    if (record.factId !== key) {
      throw new FactValidationError(`refusing to persist fact ${key}: record factId is ${record.factId}`)
    }
  }
  const serialized = serialize(
    Number.isSafeInteger(state.revision) && state.revision >= 1
      ? state
      : { ...state, revision: Math.max(1, state.revision) },
  )
  const bytes = Buffer.byteLength(serialized)
  if (bytes > options.maxBytes) {
    throw new FactLimitError(
      `fact registry would be ${bytes} bytes, above the ${options.maxBytes} byte limit; prune or shorten facts`,
      { limit: options.maxBytes, actual: bytes },
    )
  }
  return serialized
}

/**
 * Parse and validate an already-read registry JSON payload.
 */
function parseAndValidateState(target, text, options) {
  const bytes = Buffer.byteLength(text)
  if (bytes > options.maxBytes) {
    throw new FactStoreError(
      `fact registry ${target} is ${bytes} bytes, above the ${options.maxBytes} byte limit; ` +
        'inspect the file before retrying (it will not be overwritten automatically)',
      { kind: 'corrupt', path: target },
    )
  }

  const repair = `inspect ${target}, repair or remove it, then retry; the registry will not overwrite it automatically`
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new FactStoreError(
      `fact registry ${target} is not valid JSON (truncated or corrupt file); ${repair}`,
      { kind: 'corrupt', path: target, cause: error },
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FactStoreError(`fact registry ${target} must contain a JSON object; ${repair}`, {
      kind: 'corrupt',
      path: target,
    })
  }
  if (parsed.schema !== FACT_REGISTRY_SCHEMA) {
    throw new FactStoreError(
      `fact registry ${target} has schema ${JSON.stringify(parsed.schema)}; expected "${FACT_REGISTRY_SCHEMA}"; ${repair}`,
      { kind: 'corrupt', path: target },
    )
  }
  if (!Number.isSafeInteger(parsed.revision) || parsed.revision < 0) {
    throw new FactStoreError(`fact registry ${target} has an invalid revision; ${repair}`, {
      kind: 'corrupt',
      path: target,
    })
  }
  if (parsed.facts === null || typeof parsed.facts !== 'object' || Array.isArray(parsed.facts)) {
    throw new FactStoreError(`fact registry ${target} facts must be an object keyed by fact id; ${repair}`, {
      kind: 'corrupt',
      path: target,
    })
  }
  if (parsed.updatedAt !== null && (typeof parsed.updatedAt !== 'string' || Number.isNaN(Date.parse(parsed.updatedAt)))) {
    throw new FactStoreError(`fact registry ${target} has an invalid updatedAt; ${repair}`, {
      kind: 'corrupt',
      path: target,
    })
  }

  const facts = {}
  for (const [key, record] of Object.entries(parsed.facts)) {
    const validation = validateFactRecord(record)
    if (!validation.ok) {
      throw new FactStoreError(
        `fact registry ${target} contains an invalid fact ${key}: ${validation.issues.join('; ')}; ${repair}`,
        { kind: 'corrupt', path: target },
      )
    }
    if (record.factId !== key) {
      throw new FactStoreError(`fact registry ${target} entry ${key} has factId ${record.factId}; ${repair}`, {
        kind: 'corrupt',
        path: target,
      })
    }
    facts[key] = record
  }

  return {
    schema: FACT_REGISTRY_SCHEMA,
    revision: parsed.revision,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    facts,
  }
}

/**
 * Read the registry file.
 *
 * Missing file => empty registry (first use is not corruption). Anything else
 * that cannot be read as a valid `fact-registry@1` file raises a `FactStoreError`
 * that names the path, the problem and the recovery step.
 */
function readState(target, options) {
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState()
    throw new FactStoreError(
      `cannot read fact registry ${target}: ${clip(error?.message ?? error)}; check file permissions`,
      { kind: 'io', path: target, cause: error },
    )
  }
  return parseAndValidateState(target, text, options)
}

/**
 * Create a file-backed fact store.
 *
 * @param {object} [options]
 * @param {string} [options.dir] directory (defaults to `HINDSIGHT_TUNER_FACT_DIR` or `<tunerDir>/facts`)
 * @param {string} [options.path] explicit file path (tests/migrations; wins over `dir`)
 * @param {number} [options.maxFacts] fact count limit (default 500)
 * @param {number} [options.maxBytes] serialised file limit (default 2 MiB)
 * @param {number} [options.lockTimeoutMs] how long to wait for a live writer
 * @param {number} [options.lockStaleMs] unreadable-lock takeover age
 * @param {number} [options.lockMaxAgeMs] absolute lock lifetime
 * @param {() => number} [options.clock] ms clock, injectable for tests
 * @returns {{path: string, dir: string, load: Function, save: Function, mutate: Function, status: Function}}
 */
export function createFileFactStore(options = {}) {
  const dir = options.dir ? resolve(String(options.dir)) : factDir()
  const target = options.path ? resolve(String(options.path)) : join(dir, 'facts.json')
  const clock = typeof options.clock === 'function' ? options.clock : Date.now
  const nowIso = () => new Date(clock()).toISOString()
  const bounds = {
    maxFacts: Number.isSafeInteger(options.maxFacts) && options.maxFacts > 0 ? options.maxFacts : MAX_FACTS,
    maxBytes: Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_STORE_BYTES,
  }
  const lockOptions = {
    timeoutMs: Number.isSafeInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0
      ? options.lockTimeoutMs
      : LOCK_TIMEOUT_MS,
    staleMs: Number.isSafeInteger(options.lockStaleMs) && options.lockStaleMs > 0
      ? options.lockStaleMs
      : LOCK_STALE_MS,
    maxAgeMs: Number.isSafeInteger(options.lockMaxAgeMs) && options.lockMaxAgeMs > 0
      ? options.lockMaxAgeMs
      : LOCK_MAX_AGE_MS,
  }

  let cached = null

  function readStateCached() {
    let text
    try {
      text = readFileSync(target, 'utf8')
    } catch (error) {
      cached = null
      if (error?.code === 'ENOENT') return emptyState()
      throw new FactStoreError(
        `cannot read fact registry ${target}: ${clip(error?.message ?? error)}; check file permissions`,
        { kind: 'io', path: target, cause: error },
      )
    }
    if (cached !== null && cached.raw === text) {
      if (cached.state === null) cached.state = JSON.parse(text)
      return cached.state
    }
    cached = null
    const state = parseAndValidateState(target, text, bounds)
    cached = { raw: text, state }
    return state
  }

  function load() {
    return cloneJson(readStateCached())
  }

  /**
   * Replace the whole registry.
   *
   * With `expectedRevision` this is compare-and-swap; without it the write is
   * still serialised by the lock but overwrites whatever is there (a full-state
   * import). Corrupt files are never overwritten unless `recover: true` is
   * passed explicitly — that flag is the recovery path and resets the revision
   * counter to 1, so revisions issued before the repair are no longer valid CAS
   * expectations.
   */
  function save(state, { expectedRevision, recover = false } = {}) {
    if (state === null || typeof state !== 'object' || Array.isArray(state)) {
      throw new FactValidationError('save(state) requires a registry state object')
    }
    if (state.facts === null || typeof state.facts !== 'object' || Array.isArray(state.facts)) {
      throw new FactValidationError('save(state) requires state.facts to be an object')
    }
    return withLock(target, lockOptions, () => {
      let current = null
      if (expectedRevision !== undefined && expectedRevision !== null) {
        current = readStateCached()
        if (!Number.isSafeInteger(expectedRevision)) {
          throw new FactValidationError('expectedRevision must be an integer store revision')
        }
        if (current.revision !== expectedRevision) {
          throw new FactConflictError(
            `fact registry changed since revision ${expectedRevision} (current revision ${current.revision}); reload and retry`,
            { kind: 'cas', currentRevision: current.revision, expectedRevision },
          )
        }
      } else {
        try {
          current = readStateCached()
        } catch (error) {
          if (!recover) throw error
          // Explicit recovery: the corrupt bytes are the caller's to preserve.
          current = null
        }
      }
      const next = {
        schema: FACT_REGISTRY_SCHEMA,
        revision: current === null ? 1 : current.revision + 1,
        updatedAt: nowIso(),
        facts: cloneJson(state.facts),
      }
      const serialized = assertStateBounds(next, bounds)
      sweepStaleTemps(target)
      atomicWrite(target, serialized)
      cached = { raw: serialized, state: null }
      return next
    })
  }

  /**
   * Read-modify-write under the lock.
   *
   * The callback runs synchronously with a mutable draft and must not perform
   * async work (validators/Git happen before this call). It may throw to abort
   * the write: a `FactConflictError` for a duplicate/status race, a
   * `FactValidationError` for invalid edits. Returning `false` aborts without
   * writing (used for idempotent no-ops); any other return value is ignored.
   * The store bumps `revision` and `updatedAt` itself.
   *
   * A corrupt file always throws here — this is the guarantee that a crash or a
   * bad actor cannot be "repaired" by silently replacing the evidence.
   */
  function mutate(fn, { expectedRevision } = {}) {
    if (typeof fn !== 'function') throw new TypeError('mutate(fn) requires a synchronous callback')
    return withLock(target, lockOptions, () => {
      const current = readStateCached()
      if (expectedRevision !== undefined && expectedRevision !== null) {
        if (!Number.isSafeInteger(expectedRevision)) {
          throw new FactValidationError('expectedRevision must be an integer store revision')
        }
        if (current.revision !== expectedRevision) {
          throw new FactConflictError(
            `fact registry changed since revision ${expectedRevision} (current revision ${current.revision}); reload and retry`,
            { kind: 'cas', currentRevision: current.revision, expectedRevision },
          )
        }
      }
      const draft = cloneJson(current)
      const result = fn(draft)
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        throw new FactStoreError(
          'mutate() callback returned a promise; do asynchronous validation before calling mutate',
          { kind: 'io', path: target },
        )
      }
      // `false` is the documented "nothing to change" signal: skip the write
      // (and the revision bump) so idempotent operations stay idempotent.
      if (result === false) return cloneJson(current)
      const next = {
        schema: FACT_REGISTRY_SCHEMA,
        revision: current.revision + 1,
        updatedAt: nowIso(),
        facts: draft?.facts ?? {},
      }
      const serialized = assertStateBounds(next, bounds)
      sweepStaleTemps(target)
      atomicWrite(target, serialized)
      cached = { raw: serialized, state: null }
      return cloneJson(next)
    })
  }

  /** Read-only diagnostic view; never throws. */
  function status() {
    try {
      const state = readStateCached()
      return {
        ok: true,
        path: target,
        exists: existsSync(target),
        revision: state.revision,
        facts: Object.keys(state.facts).length,
        updatedAt: state.updatedAt,
        corrupt: false,
      }
    } catch (error) {
      return {
        ok: false,
        path: target,
        exists: pathExists(target),
        revision: null,
        facts: null,
        updatedAt: null,
        corrupt: true,
        error: clip(error?.message ?? error),
      }
    }
  }

  return {
    path: target,
    dir,
    load,
    save,
    mutate,
    status,
    [DETACHED_FACT_STORE]: true,
    [GET_FACT_FAST](factId) {
      const state = readStateCached()
      const record = state.facts[factId]
      return record ? cloneJson(record) : null
    },
  }
}

/** Backwards-friendly alias used by the tool/command wiring. */
export const createFactStore = createFileFactStore

/**
 * Durable retain outbox: one atomic JSON file per queued retain operation.
 *
 * Why this module exists: session retention used to live entirely in-process
 * (`scheduleRetainTask` in `lib/memory-lane.js`). The turn-ending hook advanced
 * its in-memory watermark, queued a promise, and — if the process was killed or
 * the HTTP request timed out — the turns that had already been composed were
 * gone with no trace. A memory that the agent believes it wrote is worse than no
 * memory at all, so the watermark must only move past a turn range once that
 * range is on disk.
 *
 * The store is deliberately dumb and dependency-free:
 *   - one directory per bank: `<root>/<sha256(bankId)[0..16]>/`
 *   - `ops/<operationId>.json` — one operation, written with temp+fsync+rename
 *     and re-written the same way on every state change;
 *   - `watermarks/<sha256(sessionId)[0..24]>.json` — see `watermark.js`;
 *   - `bank.json` — the bank id for the directory, so recovery never has to
 *     guess from a partially pruned ops folder.
 *
 * The operation id is a pure function of the bank and the sorted `document_id`
 * list, so re-deriving a turn range after a crash maps onto the same file and
 * the same backend documents instead of creating a second copy. `payloadHash`
 * records the content for audits but is *not* part of the id: content may be
 * re-redacted between attempts, identity may not.
 *
 * Credentials are never persisted. The payload is already redacted upstream
 * (`redactSecrets` in `lib/memory-lane.js`); the dispatcher resolves the token
 * from the current config at send time so a rotated token does not need a
 * rewrite of every queued operation.
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { tunerDir } from '../config-file.js'
import { record } from '../log.js'

/** Format marker for one durable retain operation file. */
export const RETAIN_OPERATION_SCHEMA = 'dsh-hindsight-tuner/retain-operation@1'
/** Format marker for the per-bank metadata file. */
export const RETAIN_BANK_SCHEMA = 'dsh-hindsight-tuner/retain-bank@1'

/**
 * The operation state machine.
 *
 * PENDING      queued durably, not yet sent
 * DISPATCHING  a request is in flight (a crash here is detected by age)
 * ACCEPTED     the backend accepted an async operation and gave us an id
 * APPLIED      the backend confirmed the write / the operation completed
 * RETRY_WAIT   a retryable failure happened; `nextRetryAt` decides when
 * DEAD_LETTER  no further attempts (non-retryable error or retries exhausted)
 */
export const RETAIN_STATES = Object.freeze([
  'PENDING',
  'DISPATCHING',
  'ACCEPTED',
  'APPLIED',
  'RETRY_WAIT',
  'DEAD_LETTER',
])

/** States that will never change again; only these may be pruned. */
export const TERMINAL_STATES = Object.freeze(['APPLIED', 'DEAD_LETTER'])

/**
 * Legal transitions.
 *
 * The two rules that matter for durability:
 *   - APPLIED is only reachable from a state where a backend write was actually
 *     attempted (DISPATCHING) or acknowledged (ACCEPTED) — never straight from
 *     PENDING/RETRY_WAIT, so a watermark advance always follows a real send.
 *   - Terminal states have no outgoing edges: a delivered memory cannot be
 *     re-queued by a late/duplicate recovery scan.
 *
 * DISPATCHING -> PENDING exists for stale recovery (the process that had the
 * request in flight died). ACCEPTED -> ACCEPTED is the idempotent "still
 * running, poll again later" refresh; every other same-state write is rejected
 * so callers cannot accidentally mask a missing transition.
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  // PENDING -> PENDING is the idempotent "defer" refresh (the lane is disabled
  // for this workspace right now, so try again after `nextRetryAt`); it cannot
  // skip the DISPATCHING step that a real send requires.
  PENDING: Object.freeze(['PENDING', 'DISPATCHING', 'DEAD_LETTER']),
  DISPATCHING: Object.freeze(['ACCEPTED', 'APPLIED', 'RETRY_WAIT', 'DEAD_LETTER', 'PENDING']),
  RETRY_WAIT: Object.freeze(['DISPATCHING', 'PENDING', 'DEAD_LETTER']),
  ACCEPTED: Object.freeze(['APPLIED', 'RETRY_WAIT', 'DEAD_LETTER', 'ACCEPTED']),
  APPLIED: Object.freeze([]),
  DEAD_LETTER: Object.freeze([]),
})

const CREATE_LINK_FALLBACK_CODES = new Set(['EPERM', 'EACCES', 'ENOSYS', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'])
const LOCKED_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const MAX_ATTEMPTS_KEPT = 12
const MAX_ERROR_CHARS = 400
const TEMP_PREFIX = '.tmp-'

let tempCounter = 0

/** ISO timestamp for the injected clock (kept tiny so tests can reason about it). */
export function isoNow(now = Date.now()) {
  return new Date(now).toISOString()
}

/**
 * Root of the durable store.
 *
 * Callers normally get `<tunerDir()>/retention`; `HINDSIGHT_TUNER_OUTBOX_DIR`
 * overrides it so tests can point a scratch process at a throwaway directory
 * without touching the user's real outbox.
 */
export function retentionRoot(env = process.env) {
  const override = typeof env?.HINDSIGHT_TUNER_OUTBOX_DIR === 'string' ? env.HINDSIGHT_TUNER_OUTBOX_DIR.trim() : ''
  return override || join(tunerDir(), 'retention')
}

/** Stable directory name for one bank (bank ids contain `::` and slashes-safe text). */
export function bankHash(bankId) {
  return createHash('sha256').update(String(bankId ?? '')).digest('hex').slice(0, 16)
}

/** `<root>/<bankHash>/` — the bank's private corner of the outbox. */
export function bankDirFor(bankId, { root = retentionRoot() } = {}) {
  return join(root, bankHash(bankId))
}

/** Stable file-name hash for one session's watermark file. */
export function sessionHash(sessionId) {
  return createHash('sha256').update(String(sessionId ?? '')).digest('hex').slice(0, 24)
}

/**
 * Canonical JSON: object keys sorted recursively, undefined values dropped.
 *
 * Hashing has to be independent of key order, otherwise two semantically equal
 * payloads (one re-derived after a restart) would look like different writes.
 */
export function canonicalJson(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') return JSON.stringify(value)
  if (type !== 'object') return 'null'
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    let out = `[${canonicalJson(value[0])}`
    for (let i = 1; i < value.length; i += 1) out += `,${canonicalJson(value[i])}`
    return `${out}]`
  }
  const keys = Object.keys(value)
  keys.sort()
  let out = '{'
  let first = true
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const prop = value[key]
    if (prop === undefined) continue
    out += first ? `${JSON.stringify(key)}:${canonicalJson(prop)}` : `,${JSON.stringify(key)}:${canonicalJson(prop)}`
    first = false
  }
  return `${out}}`
}

/** sha256 over the canonical payload — what was queued, for audits and dedupe checks. */
export function hashPayload(payload) {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}

/** Document ids carried by a payload, in the order they appear. */
export function documentIdsOf(payload) {
  const ids = []
  for (const item of Array.isArray(payload) ? payload : []) {
    const id = typeof item?.document_id === 'string' ? item.document_id.trim() : ''
    if (id) ids.push(id)
  }
  return ids
}

/**
 * Stable operation id: bank + sorted document ids.
 *
 * The id is the crash-recovery contract. Two processes (or the same process
 * before and after a kill) that re-derive the same turn range produce the same
 * id, so `enqueueOperation` finds the existing file instead of duplicating the
 * write, and the backend sees the same `document_id`s again.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Deterministic UUID shape from a hex digest: any hex works for the API's UUID check. */
function uuidFromHex(hex) {
  const chars = hex.slice(0, 32).toLowerCase().split('')
  chars[12] = '4'
  chars[16] = '8'
  const s = chars.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

export function operationIdFor({ bankId, documentIds = [], payloadHash = '' } = {}) {
  const sorted = [...new Set(documentIds.map((id) => String(id)))].sort()
  const identity = sorted.length > 0 ? sorted.join('\u0000') : `sha256:${payloadHash}`
  const digest = createHash('sha256').update(`${bankId}\u0000${identity}`).digest('hex')
  // The Hindsight API validates `operation_id` as a UUID; the id stays a pure
  // function of bank + sorted document ids (crash recovery relies on that).
  return uuidFromHex(digest)
}

/**
 * The operation_id to put on the wire. New operations already are UUIDs; a
 * pre-fix outbox file still holds an `op-<hex>` id and must be sent as a UUID so
 * its replay can succeed instead of repeating the 422 dead letter.
 */
export function wireOperationId(operationId) {
  const value = String(operationId ?? '').trim()
  if (UUID_RE.test(value)) return value
  return uuidFromHex(createHash('sha256').update(value || 'operation').digest('hex'))
}

/** Absolute path of one operation file. */
export function operationPath(bankDir, operationId) {
  return join(bankDir, 'ops', `${operationId}.json`)
}

/** Absolute path of the per-bank metadata file. */
export function bankMetadataPath(bankDir) {
  return join(bankDir, 'bank.json')
}

function truncate(value, max = MAX_ERROR_CHARS) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function writeFailure(file, error) {
  const code = error?.code
  const reason = code === 'EACCES' || code === 'EPERM'
    ? 'the file or its directory is not writable'
    : code === 'ENOSPC'
      ? 'the disk is full'
      : error?.message ?? String(error)
  const mapped = new Error(`cannot write ${file}: ${reason}`)
  mapped.code = code
  return mapped
}

/**
 * fsync a directory so a rename/create survives a power loss on POSIX.
 *
 * Windows cannot open a directory for fsync; there the rename itself is the
 * durability boundary NTFS gives us, so the failure is swallowed. Best effort is
 * the right contract here: a missing directory fsync weakens power-loss
 * durability, never correctness of an already-renamed file.
 */
export function fsyncDirectoryBestEffort(dir) {
  try {
    const handle = openSync(dir, 'r')
    try { fsyncSync(handle) } finally { closeSync(handle) }
  } catch {
    // Windows / some network filesystems do not support directory fsync.
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // A host without SharedArrayBuffer retries immediately.
  }
}

/**
 * Write one JSON document atomically (temp file in the same directory + fsync +
 * rename), optionally refusing to replace an existing file.
 *
 * @param {string} file destination path
 * @param {unknown} value JSON-serialisable value
 * @param {{create?: boolean}} [options] `create: true` means "insert if absent";
 *   returns `'exists'` instead of replacing, which is how concurrent enqueues of
 *   the same operation collapse into one file.
 * @returns {'created' | 'replaced' | 'exists'}
 */
export function writeJsonAtomic(file, value, { create = false } = {}) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  tempCounter += 1
  const temporary = join(dir, `${TEMP_PREFIX}${basename(file)}-${process.pid}-${Date.now()}-${tempCounter}`)
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      const handle = openSync(temporary, 'r+')
      try { fsyncSync(handle) } finally { closeSync(handle) }
    } catch {
      // fsync is best effort: the rename below still orders the new content
      // after the write for any observer that opens the target.
    }
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* nothing to clean up */ }
    throw writeFailure(file, error)
  }

  if (create) {
    try {
      linkSync(temporary, file)
      try { unlinkSync(temporary) } catch { /* already inert */ }
      fsyncDirectoryBestEffort(dir)
      return 'created'
    } catch (error) {
      if (error?.code === 'EEXIST') {
        try { unlinkSync(temporary) } catch { /* already inert */ }
        return 'exists'
      }
      if (!CREATE_LINK_FALLBACK_CODES.has(error?.code)) {
        try { unlinkSync(temporary) } catch { /* keep the original error */ }
        throw writeFailure(file, error)
      }
      // Hard links are not available here (some Windows volumes, FAT, network
      // shares). Fall back to the same existence check + rename every normal
      // write uses; two simultaneous first-writers may race, which is harmless
      // because they derived the same operation id and payload.
      if (existsSync(file)) {
        try { unlinkSync(temporary) } catch { /* already inert */ }
        return 'exists'
      }
    }
  }

  let lastError = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      renameSync(temporary, file)
      fsyncDirectoryBestEffort(dir)
      return 'replaced'
    } catch (error) {
      lastError = error
      if (!LOCKED_CODES.has(error?.code)) break
      sleepSync(15 * (attempt + 1))
    }
  }
  try { unlinkSync(temporary) } catch { /* keep the original error */ }
  throw writeFailure(file, lastError)
}

/** Read one JSON file without throwing; a missing/corrupt file is reported. */
export function readJsonFile(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, value: null, error: error?.code || String(error), missing: error?.code === 'ENOENT' }
  }
  try {
    return { ok: true, value: JSON.parse(raw), error: null, missing: false }
  } catch {
    return { ok: false, value: null, error: 'invalid-json', missing: false }
  }
}

/** Whether a transition from `from` to `to` is legal. */
export function canTransition(from, to) {
  if (!RETAIN_STATES.includes(from) || !RETAIN_STATES.includes(to)) return false
  return ALLOWED_TRANSITIONS[from].includes(to)
}

/**
 * Validate and apply one state transition.
 *
 * Throws on an unknown target state or an illegal edge. This is the only place
 * that assigns `state`, so a bug (or a hand-edited file with a made-up state)
 * cannot quietly skip the state machine and, say, jump straight to APPLIED
 * without a watermark-owning send.
 */
export function transitionOperation(operation, nextState, patch = {}) {
  if (!operation || typeof operation !== 'object') throw new TypeError('transitionOperation: operation is required')
  if (!RETAIN_STATES.includes(nextState)) {
    throw new Error(`unknown retain operation state ${JSON.stringify(nextState)}`)
  }
  if (!canTransition(operation.state, nextState)) {
    throw new Error(`illegal retain operation transition ${operation.state} -> ${nextState} (${operation.operationId ?? 'unknown'})`)
  }
  const next = {
    ...operation,
    ...patch,
    state: nextState,
    updatedAt: patch.updatedAt ?? isoNow(),
  }
  if (Array.isArray(next.attempts) && next.attempts.length > MAX_ATTEMPTS_KEPT) {
    next.attempts = next.attempts.slice(-MAX_ATTEMPTS_KEPT)
  }
  return next
}

/** Append one bounded attempt record to an operation patch. */
export function withAttempt(operation, attempt) {
  const attempts = Array.isArray(operation?.attempts) ? [...operation.attempts] : []
  attempts.push({ at: isoNow(), ...attempt })
  return attempts.slice(-MAX_ATTEMPTS_KEPT)
}

/** Write the bank metadata file (recovery identity + readable directory). */
export function writeBankMetadata(bankDir, bankId) {
  const path = bankMetadataPath(bankDir)
  const existing = readJsonFile(path)
  const previous = existing.ok && existing.value && typeof existing.value === 'object' ? existing.value : {}
  const now = isoNow()
  const metadata = {
    schema: RETAIN_BANK_SCHEMA,
    bankId,
    createdAt: previous.bankId === bankId && typeof previous.createdAt === 'string' ? previous.createdAt : now,
    updatedAt: now,
  }
  try {
    writeJsonAtomic(path, metadata)
  } catch {
    // The bank id is also carried by every operation file, so a read-only
    // metadata write must not fail the enqueue it is describing.
  }
  return metadata
}

/** Read a bank's `bank.json`, accepting only the current schema. */
export function readBankMetadata(bankDir) {
  const result = readJsonFile(bankMetadataPath(bankDir))
  const value = result.ok ? result.value : null
  if (!value || typeof value !== 'object' || typeof value.bankId !== 'string' || value.bankId === '') return null
  return {
    schema: value.schema ?? null,
    bankId: value.bankId,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : null,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
  }
}

/**
 * Every bank directory under the outbox root.
 *
 * A missing root is not an error: a fresh install has no outbox yet and
 * recovery must not create one just to discover that.
 */
export function listBankDirs(root = retentionRoot()) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name))
    .sort()
}

/** Operation files in one bank directory (name order, deterministic). */
export function listOperationFiles(bankDir) {
  let names
  try {
    names = readdirSync(join(bankDir, 'ops'))
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => join(bankDir, 'ops', name))
    .sort()
}

/** Remove temp files a crashed writer left behind (best effort). */
export function sweepStaleTemps(dir, { minAgeMs = 60_000, now = Date.now() } = {}) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!name.startsWith(TEMP_PREFIX)) continue
    try {
      const path = join(dir, name)
      if (now - statSync(path).mtimeMs < minAgeMs) continue
      unlinkSync(path)
      removed += 1
    } catch {
      // A live writer may have renamed it between the two calls.
    }
  }
  return removed
}

function normalizeOperation(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.schema !== RETAIN_OPERATION_SCHEMA) return null
  if (typeof raw.operationId !== 'string' || !raw.operationId) return null
  if (typeof raw.bankId !== 'string' || !raw.bankId) return null
  if (!RETAIN_STATES.includes(raw.state)) return null
  if (!Array.isArray(raw.payload)) return null
  return {
    ...raw,
    retryCount: Number.isInteger(raw.retryCount) && raw.retryCount >= 0 ? raw.retryCount : 0,
    attempts: Array.isArray(raw.attempts) ? raw.attempts.slice(-MAX_ATTEMPTS_KEPT) : [],
    documentIds: Array.isArray(raw.documentIds) ? raw.documentIds.filter((id) => typeof id === 'string') : [],
  }
}

/** Read and validate one operation file. */
export function readOperationFile(file) {
  const result = readJsonFile(file)
  if (!result.ok) return { ok: false, operation: null, file, error: result.error, missing: result.missing, unsupported: false }
  // A file written by a *different* version of this module is not corrupt: leave
  // it alone so a downgrade cannot destroy or rewrite a newer outbox. Recovery
  // skips it silently; the enqueue path refuses rather than clobbering it.
  const rawSchema = result.value && typeof result.value === 'object' ? result.value.schema : null
  if (rawSchema !== RETAIN_OPERATION_SCHEMA) {
    return { ok: false, operation: null, file, error: 'unsupported-schema', missing: false, unsupported: true }
  }
  const operation = normalizeOperation(result.value)
  if (!operation) return { ok: false, operation: null, file, error: 'invalid-operation', missing: false, unsupported: false }
  return { ok: true, operation, file, error: null, missing: false, unsupported: false }
}

/**
 * Read every operation of one bank.
 *
 * A corrupt file is *renamed aside* (`<name>.corrupt-<stamp>`) rather than
 * deleted: it holds user conversation text, so a future repair can still inspect
 * it, while the dispatcher stops tripping over it on every recovery pass. The
 * journal records the incident so `status` can surface it.
 */
export function listOperations(bankDir, { journal = true } = {}) {
  const operations = []
  const corrupt = []
  const unsupported = []
  for (const file of listOperationFiles(bankDir)) {
    const result = readOperationFile(file)
    if (result.ok) {
      operations.push({ ...result, bankDir })
      continue
    }
    if (result.unsupported) {
      // Do not touch it and do not journal on every scan: another (newer) version
      // owns this file's schema.
      unsupported.push({ file, error: result.error })
      continue
    }
    corrupt.push({ file, error: result.error })
    try {
      renameSync(file, `${file}.corrupt-${Date.now()}`)
    } catch {
      // If the rename fails the file stays and will be reported again.
    }
    if (journal) {
      record({
        event: 'retain_outbox_corrupt',
        bank: readBankMetadata(bankDir)?.bankId ?? null,
        file: basename(file),
        error: truncate(result.error),
      })
    }
  }
  return { operations, corrupt, unsupported }
}

/** Rewrite one operation in place through the atomic writer. */
export function writeOperationFile(file, operation) {
  writeJsonAtomic(file, operation)
}

/**
 * Enqueue one durable retain operation.
 *
 * Ordering matters for crash safety: the operation file is created first, and
 * only after this returns does the caller persist the capture watermark. A crash
 * in between re-derives the same turn range, computes the same operation id, and
 * finds the existing file — one backend write, not two.
 *
 * @returns {{operation: object, deduped: boolean, file: string, bankDir: string}}
 */
export function enqueueOperation({
  bankId,
  cwd = null,
  apiUrl = null,
  sessionId = null,
  sourceEventRange = null,
  payload,
  documentIds = null,
  tags = [],
  strategy = null,
  observationScopes = undefined,
  maxRetries = 5,
  turns = null,
  root = retentionRoot(),
  now = () => isoNow(),
} = {}) {
  if (typeof bankId !== 'string' || bankId.trim() === '') {
    throw new TypeError('enqueueOperation: bankId is required')
  }
  const items = Array.isArray(payload) ? payload.filter((item) => item && typeof item.content === 'string' && item.content.trim()) : []
  if (items.length === 0) throw new TypeError('enqueueOperation: payload must contain at least one item with content')

  const payloadHash = hashPayload(items)
  const docs = Array.isArray(documentIds) && documentIds.length > 0
    ? [...new Set(documentIds.map((id) => String(id)).filter(Boolean))]
    : [...new Set(documentIdsOf(items))]
  const operationId = operationIdFor({ bankId, documentIds: docs, payloadHash })
  const bankDir = bankDirFor(bankId, { root })
  const file = operationPath(bankDir, operationId)

  if (existsSync(file)) {
    const existing = readOperationFile(file)
    if (existing.ok) return { operation: existing.operation, deduped: true, file, bankDir }
    if (existing.unsupported) {
      // Never clobber a file owned by another version's schema. Throwing lets the
      // caller journal the failure and use the legacy path, which is safe because
      // the backend dedupes on the same document ids.
      throw new Error(`${file} was written by an unsupported retain-operation schema; leaving it untouched`)
    }
    // A corrupt file of the same identity is moved aside so this turn is not lost.
    try { renameSync(file, `${file}.corrupt-${Date.now()}`) } catch { /* handled below */ }
  }

  writeBankMetadata(bankDir, bankId)
  const timestamp = now()
  const range = Array.isArray(sourceEventRange) && sourceEventRange.length === 2
    && Number.isInteger(sourceEventRange[0]) && Number.isInteger(sourceEventRange[1])
    ? [sourceEventRange[0], sourceEventRange[1]]
    : null
  const operation = {
    schema: RETAIN_OPERATION_SCHEMA,
    operationId,
    bankId,
    cwd: typeof cwd === 'string' && cwd !== '' ? cwd : null,
    apiUrl: typeof apiUrl === 'string' && apiUrl !== '' ? apiUrl : null,
    sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
    sourceEventRange: range,
    documentIds: docs,
    payloadHash,
    payload: items,
    tags: Array.isArray(tags) ? tags.filter((tag) => typeof tag === 'string' && tag.trim()).map((tag) => tag.trim()) : [],
    strategy: typeof strategy === 'string' && strategy ? strategy : null,
    observationScopes: observationScopes === undefined ? null : observationScopes,
    state: 'PENDING',
    retryCount: 0,
    nextRetryAt: null,
    nextPollAt: null,
    backendOperationId: null,
    lastError: null,
    maxRetries: Number.isInteger(maxRetries) && maxRetries >= 1 ? maxRetries : 5,
    turns: Number.isInteger(turns) && turns >= 0 ? turns : null,
    pollAttempts: 0,
    unknownPolls: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    attempts: [],
  }

  const written = writeJsonAtomic(file, operation, { create: true })
  if (written === 'exists') {
    const existing = readOperationFile(file)
    if (existing.ok) return { operation: existing.operation, deduped: true, file, bankDir }
    // Vanished between the link attempt and the read: fall through and rewrite.
    writeJsonAtomic(file, operation)
  }
  record({
    event: 'retain_outbox_enqueue',
    bank: bankId,
    operationId,
    count: items.length,
    session: sessionId ?? undefined,
    range: range ?? undefined,
  })
  return { operation, deduped: false, file, bankDir }
}

/**
 * Bounded pruning of finished operations.
 *
 * Only terminal rows are ever removed: an unapplied operation is the only copy
 * of that turn range and deleting it would be exactly the silent loss this
 * module exists to prevent. The cap keeps a chatty long-lived profile from
 * growing the outbox without bound; the age keeps a stale audit trail from
 * doing the same.
 */
export function pruneFinishedOperations(bankDir, {
  maxFinishedOps = 200,
  maxFinishedAgeMs = 7 * 24 * 60 * 60 * 1000,
  now = Date.now(),
} = {}) {
  const { operations } = listOperations(bankDir, { journal: false })
  const finished = operations
    .filter((entry) => TERMINAL_STATES.includes(entry.operation.state))
    .sort((left, right) => {
      const rightAt = Date.parse(right.operation.updatedAt ?? '') || 0
      const leftAt = Date.parse(left.operation.updatedAt ?? '') || 0
      return rightAt - leftAt
    })
  const keep = Math.max(0, Math.trunc(maxFinishedOps))
  const removed = []
  finished.forEach((entry, index) => {
    const updatedAt = Date.parse(entry.operation.updatedAt ?? '') || 0
    const tooOld = maxFinishedAgeMs >= 0 && now - updatedAt > maxFinishedAgeMs
    if (index < keep && !tooOld) return
    try {
      unlinkSync(entry.file)
      removed.push(entry.operation.operationId)
    } catch {
      // A concurrent prune or an in-flight recovery already removed it.
    }
  })
  return { removed, kept: Math.min(keep, finished.length - removed.length) }
}

/** Counters for one bank directory (used by `status` and tests). */
export function outboxCounters(bankDir) {
  const counters = {
    bankId: readBankMetadata(bankDir)?.bankId ?? null,
    total: 0,
    pending: 0,
    dispatching: 0,
    accepted: 0,
    applied: 0,
    retryWait: 0,
    deadLetter: 0,
  }
  const { operations } = listOperations(bankDir, { journal: false })
  counters.total = operations.length
  for (const { operation } of operations) {
    if (operation.state === 'PENDING') counters.pending += 1
    else if (operation.state === 'DISPATCHING') counters.dispatching += 1
    else if (operation.state === 'ACCEPTED') counters.accepted += 1
    else if (operation.state === 'APPLIED') counters.applied += 1
    else if (operation.state === 'RETRY_WAIT') counters.retryWait += 1
    else if (operation.state === 'DEAD_LETTER') counters.deadLetter += 1
  }
  return counters
}

/** Counters for every bank under the root, plus a total row. */
export function outboxStats(root = retentionRoot()) {
  const banks = listBankDirs(root).map((bankDir) => outboxCounters(bankDir))
  const totals = {
    banks: banks.length,
    total: 0,
    pending: 0,
    dispatching: 0,
    accepted: 0,
    applied: 0,
    retryWait: 0,
    deadLetter: 0,
  }
  for (const bank of banks) {
    for (const key of ['total', 'pending', 'dispatching', 'accepted', 'applied', 'retryWait', 'deadLetter']) {
      totals[key] += bank[key]
    }
  }
  return { root, banks, totals }
}

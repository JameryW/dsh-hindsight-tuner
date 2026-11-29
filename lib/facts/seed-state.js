/**
 * Durable local bookkeeping for fact-seed reconciliation (v0.28).
 *
 * Why this exists: v0.27's seed bridge was upsert-only. It could publish a
 * verified fact into a Hindsight bank, but nothing remembered *which* documents
 * it had published, so an invalidated/superseded/removed fact left its seeded
 * document in the bank forever. Reconciliation needs a tombstone list: the fact
 * ids and document ids this plugin itself created, their fact revision and
 * rendered-content hash at seed time, and when they were last synced.
 *
 * This module owns only that local bookkeeping:
 *
 * - One small JSON file at `<factDir>/seed-state.json`, schema
 *   `fact-seed-state@1`. It is *not* a fact store and contains no claims,
 *   prompts, evidence text, tokens or paths: entries are identity + revision +
 *   hash only. That keeps the file safe to inspect and means a leaked state file
 *   cannot leak memory content.
 * - Tolerant reads. A missing file is a normal "never seeded" state. A corrupt
 *   or permission-blocked file returns *empty* banks plus an `error`, never a
 *   partial set of entries: reconciliation must not delete documents based on a
 *   half-readable tombstone list. The caller decides whether to overwrite it
 *   after a successful re-seed.
 * - Atomic writes (temp + fsync + rename) with a bounded file: at most
 *   `MAX_SEED_STATE_BANKS` banks and `MAX_SEED_STATE_ENTRIES` entries. Oldest
 *   entries/banks are pruned deterministically (by `updatedAt`, then fact id /
 *   bank key) so repeated reconciliation of a long-lived project cannot grow
 *   the file without bound.
 * - Writes never throw: reconciliation is a maintenance action, and a
 *   bookkeeping failure must be reported as `{ok:false,error}` while the
 *   already-performed HTTP work remains visible to the caller.
 *
 * The state is deliberately *local* bookkeeping, not proof: if the file is
 * deleted, the next reconcile has no tombstones (and therefore deletes nothing).
 * The fact registry remains the source of truth for which facts are current.
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'

import { factDir } from './store.js'
import { isFactId } from './anchor.js'
import { FACT_STATUSES } from './model.js'

/** Persisted seed-state schema id. Bump only with a migration. */
export const FACT_SEED_STATE_SCHEMA = 'dsh-hindsight-tuner/fact-seed-state@1'

/** At most this many banks are retained in one state file. */
export const MAX_SEED_STATE_BANKS = 50
/** At most this many tracked fact entries are retained in one state file. */
export const MAX_SEED_STATE_ENTRIES = 2000

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u
const SHA256_RE = /^[0-9a-f]{64}$/i
const LOCKED_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const ENTRY_KEYS = Object.freeze([
  'factId', 'documentId', 'revision', 'statusAtSeed', 'contentHash', 'seededAt', 'updatedAt',
])

let tempCounter = 0

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clip(text, limit = 240) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function nowIso() {
  return new Date().toISOString()
}

function isoOrNull(value) {
  if (typeof value !== 'string') return null
  const stamp = Date.parse(value)
  if (Number.isNaN(stamp)) return null
  return new Date(stamp).toISOString()
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // Hosts without SharedArrayBuffer retry without a pause.
  }
}

/**
 * Default state-file path under the fact registry directory.
 *
 * `HINDSIGHT_TUNER_FACT_DIR` (read by `factDir()`) isolates tests and lets a
 * profile pin the fact data elsewhere; the seed state travels with it because
 * both describe the same registry.
 *
 * @param {string} [dir]
 * @returns {string}
 */
export function seedStatePath(dir = factDir()) {
  return resolve(String(dir), 'seed-state.json')
}

/**
 * Stable short key for a bank id.
 *
 * Bank ids can contain characters and be long; the state file keys banks by a
 * short hash and stores the real `bankId` inside the bank object, so the file
 * stays compact while remaining human-inspectable. The hash is deterministic,
 * so two processes resolving the same bank always address the same entry.
 *
 * @param {string} bankId
 * @returns {string} `bank-` + first 16 hex chars of sha256(bankId)
 * @throws {TypeError} for an empty/non-string bank id (a bug in the caller,
 *   not user data; callers must resolve the bank first)
 */
export function bankStateKey(bankId) {
  if (typeof bankId !== 'string' || bankId.trim() === '') {
    throw new TypeError('bankStateKey requires a non-empty bank id')
  }
  return `bank-${createHash('sha256').update(bankId.trim(), 'utf8').digest('hex').slice(0, 16)}`
}

/** A fresh, empty state object. */
export function emptySeedState() {
  return { schema: FACT_SEED_STATE_SCHEMA, banks: {} }
}

function entriesList(entries) {
  if (Array.isArray(entries)) return entries
  if (isPlainObject(entries)) return Object.values(entries)
  return []
}

/**
 * Sanitise one entry for persistence. Unknown fields (including a stray claim)
 * are dropped, so this file can never become a second copy of model memory.
 * Returns null for an entry that cannot be tracked safely.
 */
function sanitizeEntry(raw) {
  if (!isPlainObject(raw)) return null
  const factId = typeof raw.factId === 'string' ? raw.factId.trim().toLowerCase() : ''
  if (!isFactId(factId)) return null
  const documentId = typeof raw.documentId === 'string' ? raw.documentId.trim() : ''
  if (!documentId || documentId.length > 128 || CONTROL_RE.test(documentId)) return null
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) return null
  const statusAtSeed = typeof raw.statusAtSeed === 'string' && FACT_STATUSES.includes(raw.statusAtSeed)
    ? raw.statusAtSeed
    : 'verified'
  let contentHash = null
  if (raw.contentHash !== undefined && raw.contentHash !== null) {
    if (typeof raw.contentHash !== 'string' || !SHA256_RE.test(raw.contentHash)) return null
    contentHash = raw.contentHash.toLowerCase()
  }
  const seededAt = isoOrNull(raw.seededAt) ?? nowIso()
  const updatedAt = isoOrNull(raw.updatedAt) ?? seededAt
  return {
    factId,
    documentId,
    revision: raw.revision,
    statusAtSeed,
    contentHash,
    seededAt,
    updatedAt,
  }
}

/**
 * Strict validation for a persisted entry (read path).
 *
 * Unlike `sanitizeEntry` this rejects unknown fields: a state file that has
 * grown a `claim` field (or any future/invalid field) is not trusted even in
 * part, because the read path is what authorises deletions.
 *
 * @returns {string|null} an error message, or null when valid
 */
function validateEntry(raw, key) {
  if (!isPlainObject(raw)) return `entry ${key} is not an object`
  for (const field of Object.keys(raw)) {
    if (!ENTRY_KEYS.includes(field)) return `entry ${key} has unknown field "${field}"`
  }
  if (typeof raw.factId !== 'string' || !isFactId(raw.factId)) return `entry ${key} has an invalid factId`
  if (raw.factId !== key) return `entry ${key} factId does not match its key`
  if (typeof raw.documentId !== 'string' || raw.documentId.trim() === '' || raw.documentId.length > 128) {
    return `entry ${key} has an invalid documentId`
  }
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) return `entry ${key} has an invalid revision`
  if (typeof raw.statusAtSeed !== 'string' || !FACT_STATUSES.includes(raw.statusAtSeed)) {
    return `entry ${key} has an invalid statusAtSeed`
  }
  if (raw.contentHash !== null && (typeof raw.contentHash !== 'string' || !SHA256_RE.test(raw.contentHash))) {
    return `entry ${key} has an invalid contentHash`
  }
  for (const field of ['seededAt', 'updatedAt']) {
    if (typeof raw[field] !== 'string' || Number.isNaN(Date.parse(raw[field]))) {
      return `entry ${key} has an invalid ${field}`
    }
  }
  return null
}

/**
 * Prune a sanitised banks map to the configured bounds.
 *
 * Deterministic order: entries are sorted by `updatedAt`, then `seededAt`, then
 * `factId`; the oldest are dropped first. Banks are sorted by `updatedAt`
 * descending (newest kept), then key ascending so equal timestamps are stable.
 * A final total-entry pass applies the same oldest-first rule across banks, so
 * no combination of banks can exceed the entry bound.
 */
function pruneBanks(banks) {
  let prunedEntries = 0
  for (const bank of Object.values(banks)) {
    const entries = Object.values(bank.entries)
    if (entries.length <= MAX_SEED_STATE_ENTRIES) continue
    entries.sort((left, right) =>
      String(left.updatedAt).localeCompare(String(right.updatedAt))
      || String(left.seededAt).localeCompare(String(right.seededAt))
      || left.factId.localeCompare(right.factId))
    const keep = new Set(entries.slice(entries.length - MAX_SEED_STATE_ENTRIES).map((entry) => entry.factId))
    for (const factId of Object.keys(bank.entries)) {
      if (!keep.has(factId)) {
        delete bank.entries[factId]
        prunedEntries += 1
      }
    }
  }

  const bankList = Object.entries(banks)
  if (bankList.length > MAX_SEED_STATE_BANKS) {
    bankList.sort(([leftKey, left], [rightKey, right]) =>
      String(right.updatedAt).localeCompare(String(left.updatedAt))
      || leftKey.localeCompare(rightKey))
    for (const [key] of bankList.slice(MAX_SEED_STATE_BANKS)) {
      delete banks[key]
    }
  }

  const pairs = []
  for (const [bankKey, bank] of Object.entries(banks)) {
    for (const entry of Object.values(bank.entries)) pairs.push({ bankKey, entry })
  }
  if (pairs.length > MAX_SEED_STATE_ENTRIES) {
    pairs.sort((left, right) =>
      String(left.entry.updatedAt).localeCompare(String(right.entry.updatedAt))
      || String(left.entry.seededAt).localeCompare(String(right.entry.seededAt))
      || left.entry.factId.localeCompare(right.entry.factId))
    const removeCount = pairs.length - MAX_SEED_STATE_ENTRIES
    for (const pair of pairs.slice(0, removeCount)) {
      delete banks[pair.bankKey].entries[pair.entry.factId]
      prunedEntries += 1
    }
  }

  return { banks, prunedEntries, prunedBanks: Math.max(0, bankList.length - MAX_SEED_STATE_BANKS) }
}

/**
 * Write the seed state atomically. Never throws.
 *
 * The state is sanitised/pruned first: unknown entry fields (claim text!), bad
 * ids and malformed values are dropped rather than persisted. A failed write
 * leaves the previous file in place (temp file removed) and returns an
 * actionable `{ok:false,error}`.
 *
 * @param {object} state `{schema?, banks}`
 * @param {{path?: string}} [options]
 * @returns {{ok: boolean, path: string, error: string|null, dropped?: number, pruned?: object}}
 */
export function writeSeedState(state, { path } = {}) {
  const target = path ? resolve(String(path)) : seedStatePath()
  let temp = null
  try {
    if (!isPlainObject(state) || !isPlainObject(state.banks)) {
      return { ok: false, path: target, error: 'seed state requires a banks object' }
    }
    const banks = {}
    let dropped = 0
    for (const bank of Object.values(state.banks)) {
      if (!isPlainObject(bank)) {
        dropped += 1
        continue
      }
      const bankId = typeof bank.bankId === 'string' ? bank.bankId.trim() : ''
      if (!bankId || bankId.length > 200 || CONTROL_RE.test(bankId)) {
        dropped += 1
        continue
      }
      const entries = {}
      for (const raw of entriesList(bank.entries)) {
        const entry = sanitizeEntry(raw)
        if (!entry) {
          dropped += 1
          continue
        }
        entries[entry.factId] = entry
      }
      banks[bankStateKey(bankId)] = {
        bankId,
        entries,
        updatedAt: isoOrNull(bank.updatedAt) ?? nowIso(),
      }
    }
    const pruned = pruneBanks(banks)
    const payload = { schema: FACT_SEED_STATE_SCHEMA, banks: pruned.banks }
    const body = `${JSON.stringify(payload, null, 2)}\n`

    mkdirSync(dirname(target), { recursive: true })
    tempCounter += 1
    temp = `${target}.tmp-${process.pid}-${Date.now()}-${tempCounter}`
    writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 })
    try {
      const handle = openSync(temp, 'r+')
      try {
        fsyncSync(handle)
      } finally {
        closeSync(handle)
      }
    } catch {
      // fsync is best effort; rename is the atomicity guarantee.
    }
    let lastError = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(temp, target)
        temp = null
        lastError = null
        break
      } catch (error) {
        lastError = error
        if (!LOCKED_CODES.has(error?.code)) break
        sleepSync(10 * (attempt + 1))
      }
    }
    if (lastError) throw lastError
    return {
      ok: true,
      path: target,
      error: null,
      dropped,
      pruned: { banks: pruned.prunedBanks, entries: pruned.prunedEntries },
    }
  } catch (error) {
    if (temp) {
      try {
        unlinkSync(temp)
      } catch {
        // Nothing to clean up.
      }
    }
    return { ok: false, path: target, error: `cannot write seed state ${target}: ${clip(error?.message ?? error)}` }
  }
}

/**
 * Read the seed state tolerantly. Never throws.
 *
 * Missing file → empty banks, `error:null`. Corrupt JSON, wrong schema, an
 * unknown field, an invalid entry or a permission problem → empty banks plus an
 * actionable `error`. Empty banks is the safety property: reconciliation plans
 * deletions only from trusted entries, so a corrupt file disables deletes
 * rather than guessing.
 *
 * @param {{path?: string}} [options]
 * @returns {{schema: string, banks: object, path: string, error: string|null, exists: boolean}}
 */
export function readSeedState({ path } = {}) {
  const target = path ? resolve(String(path)) : seedStatePath()
  const empty = { schema: FACT_SEED_STATE_SCHEMA, banks: {}, path: target, error: null, exists: false }
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return empty
    return {
      ...empty,
      error: `cannot read seed state ${target}: ${clip(error?.message ?? error)}; no seed tombstones are trusted this run`,
    }
  }

  const repair = `inspect ${target}; reconciliation will not delete documents based on it`
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return {
      ...empty,
      error: `seed state ${target} is not valid JSON (truncated or corrupt): ${clip(error?.message ?? error)}; ${repair}`,
    }
  }
  if (!isPlainObject(parsed)) {
    return { ...empty, error: `seed state ${target} must contain a JSON object; ${repair}` }
  }
  if (parsed.schema !== FACT_SEED_STATE_SCHEMA) {
    return {
      ...empty,
      error: `seed state ${target} has schema ${JSON.stringify(parsed.schema)}; expected "${FACT_SEED_STATE_SCHEMA}"; ${repair}`,
    }
  }
  if (!isPlainObject(parsed.banks)) {
    return { ...empty, error: `seed state ${target} has an invalid banks object; ${repair}` }
  }

  const banks = {}
  for (const [key, bank] of Object.entries(parsed.banks)) {
    if (!isPlainObject(bank)) return { ...empty, error: `seed state ${target} bank ${key} is not an object; ${repair}` }
    const bankId = typeof bank.bankId === 'string' ? bank.bankId.trim() : ''
    if (!bankId || CONTROL_RE.test(bankId)) {
      return { ...empty, error: `seed state ${target} bank ${key} has an invalid bankId; ${repair}` }
    }
    let expectedKey
    try {
      expectedKey = bankStateKey(bankId)
    } catch {
      return { ...empty, error: `seed state ${target} bank ${key} has an invalid bankId; ${repair}` }
    }
    if (key !== expectedKey) {
      return { ...empty, error: `seed state ${target} bank ${key} does not match its bankId key; ${repair}` }
    }
    if (!isPlainObject(bank.entries)) {
      return { ...empty, error: `seed state ${target} bank ${key} has an invalid entries object; ${repair}` }
    }
    const entries = {}
    for (const [entryKey, raw] of Object.entries(bank.entries)) {
      const problem = validateEntry(raw, entryKey)
      if (problem) return { ...empty, error: `seed state ${target}: ${problem}; ${repair}` }
      entries[entryKey] = {
        factId: raw.factId.toLowerCase(),
        documentId: raw.documentId.trim(),
        revision: raw.revision,
        statusAtSeed: raw.statusAtSeed,
        contentHash: raw.contentHash === null ? null : raw.contentHash.toLowerCase(),
        seededAt: new Date(raw.seededAt).toISOString(),
        updatedAt: new Date(raw.updatedAt).toISOString(),
      }
    }
    const updatedAt = bank.updatedAt === null || bank.updatedAt === undefined
      ? null
      : isoOrNull(bank.updatedAt)
    if (bank.updatedAt !== null && bank.updatedAt !== undefined && updatedAt === null) {
      return { ...empty, error: `seed state ${target} bank ${key} has an invalid updatedAt; ${repair}` }
    }
    banks[key] = { bankId, entries, updatedAt }
  }

  return { schema: FACT_SEED_STATE_SCHEMA, banks, path: target, error: null, exists: true }
}

/**
 * Read one bank's tracked entries from a state object.
 *
 * Returns a defensive copy; a missing bank yields an empty entry map (the
 * normal "this bank was never reconciled" state).
 *
 * @param {{banks?: object}|null|undefined} state
 * @param {string} bankId
 * @returns {{bankId: string, entries: object, updatedAt: string|null}}
 */
export function getBankState(state, bankId) {
  const clean = typeof bankId === 'string' ? bankId.trim() : ''
  if (!clean) throw new TypeError('getBankState requires a non-empty bank id')
  let key
  try {
    key = bankStateKey(clean)
  } catch {
    return { bankId: clean, entries: {}, updatedAt: null }
  }
  const bank = state?.banks?.[key]
  if (!isPlainObject(bank)) return { bankId: clean, entries: {}, updatedAt: null }
  return structuredClone({
    bankId: typeof bank.bankId === 'string' ? bank.bankId : clean,
    entries: isPlainObject(bank.entries) ? bank.entries : {},
    updatedAt: typeof bank.updatedAt === 'string' ? bank.updatedAt : null,
  })
}

/**
 * Replace one bank's tracked entries in `state` (mutates and returns the bank).
 *
 * Entries are sanitised with the same allow-list as `writeSeedState`, so a
 * caller cannot smuggle claim text into the state file. Used by reconciliation
 * after successful upserts/deletes; the caller writes the state afterwards via
 * `writeSeedState`.
 *
 * @param {object} state full seed state (mutated)
 * @param {string} bankId
 * @param {{entries?: object|object[], updatedAt?: string}} [options]
 * @returns {{bankId: string, entries: object, updatedAt: string}}
 */
export function setBankState(state, bankId, { entries, updatedAt } = {}) {
  if (!isPlainObject(state)) throw new TypeError('setBankState requires a seed state object')
  const clean = typeof bankId === 'string' ? bankId.trim() : ''
  if (!clean) throw new TypeError('setBankState requires a non-empty bank id')
  if (!isPlainObject(state.banks)) state.banks = {}
  const map = {}
  for (const raw of entriesList(entries)) {
    const entry = sanitizeEntry(raw)
    if (entry) map[entry.factId] = entry
  }
  const bank = {
    bankId: clean,
    entries: map,
    updatedAt: isoOrNull(updatedAt) ?? nowIso(),
  }
  state.banks[bankStateKey(clean)] = bank
  return bank
}

/** Whether a path currently exists (diagnostics/tests; never throws). */
export function seedStateExists(path = seedStatePath()) {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

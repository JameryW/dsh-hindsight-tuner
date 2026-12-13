/**
 * Duplicate detection and supersede-graph integrity for the Fact Registry.
 *
 * Two separate problems live here because both are pure set operations over the
 * registry state and both are needed by `registry.js`:
 *
 * 1. A duplicate fact is two records that assert the same thing in the same
 *    scope. "Same thing" is content-addressed (scope key + type + claim hash),
 *    so whitespace-only differences and retried writes are one fact, while the
 *    same sentence in another project or on another branch stays separate.
 * 2. A supersede edge says "the new fact replaces the old one". The graph must
 *    stay acyclic and resolvable: a self-edge or a cycle would make "which fact
 *    is current?" unanswerable and permanently break the superseded history.
 *
 * Nothing here reads or writes disk; the caller passes a facts map (or a state
 * object / array of records) so these helpers are usable from a command, a test
 * or the registry under its lock.
 */

import {
  claimHash,
  factScopeKey,
  normalizeClaim,
} from './model.js'
import { cloneJson } from './store.js'

/** Accepted container shapes: `{facts: {...}}`, a facts map, or an array. */
function factsObject(source) {
  if (Array.isArray(source)) {
    const out = {}
    for (const record of source) {
      if (record && typeof record === 'object' && typeof record.factId === 'string') out[record.factId] = record
    }
    return out
  }
  if (source && typeof source === 'object') {
    if (source.facts && typeof source.facts === 'object' && !Array.isArray(source.facts)) return source.facts
    return source
  }
  return {}
}

/**
 * Identity tuple used for dedupe.
 *
 * `claimHash` is computed lazily from a claim when a normalised input is not
 * supplied (e.g. comparing an existing record to a raw patch).
 */
export function factIdentity(source) {
  if (!source || typeof source !== 'object') return null
  const scope = source.scope && typeof source.scope === 'object' ? source.scope : {}
  const projectId = typeof scope.projectId === 'string' ? scope.projectId.trim() : ''
  const type = typeof source.type === 'string' ? source.type : ''
  let hash = typeof source.claimHash === 'string' ? source.claimHash : null
  if (!hash && typeof source.claim === 'string') {
    try {
      hash = claimHash(normalizeClaim(source.claim))
    } catch {
      hash = null
    }
  }
  if (!projectId || !type || !hash) return null
  return { scopeKey: factScopeKey(scope), type, claimHash: hash }
}

/**
 * Find an existing fact with the same scope, type and claim hash.
 *
 * @param {object|object[]} source facts map, registry state or record array
 * @param {object} candidate fact-like object (`{scope, type, claim}` or normalised input)
 * @param {{excludeFactId?: string|null}} [options]
 * @returns {object|null} the duplicate record, or null
 */
export function findDuplicate(source, candidate, options = {}) {
  const identity = factIdentity(candidate)
  if (!identity) return null
  const facts = factsObject(source)
  for (const record of Object.values(facts)) {
    if (!record || typeof record !== 'object') continue
    if (options.excludeFactId && record.factId === options.excludeFactId) continue
    const other = factIdentity(record)
    if (!other) continue
    if (other.scopeKey === identity.scopeKey && other.type === identity.type && other.claimHash === identity.claimHash) {
      return record
    }
  }
  return null
}

/**
 * Walk a fact's supersedes chain (newest -> older). Bounded to avoid looping on
 * corrupt data even though the registry rejects cycles on write.
 *
 * @param {object|object[]} source
 * @param {string} startId
 * @param {number} [limit]
 * @returns {string[]} ids reachable from `startId` (excluding `startId` unless cyclic corrupt data)
 */
export function supersedesChain(source, startId, limit = 32) {
  const facts = factsObject(source)
  const seen = new Set([startId])
  const chain = []
  const queue = [startId]
  while (queue.length > 0 && chain.length < limit) {
    const current = queue.shift()
    const record = facts[current]
    const targets = Array.isArray(record?.supersedes) ? record.supersedes : []
    for (const target of targets) {
      if (seen.has(target)) continue
      seen.add(target)
      chain.push(target)
      queue.push(target)
    }
  }
  return chain
}

/**
 * Validate that `newId` may supersede every id in `oldIds`.
 *
 * Checks, in order: ids are non-empty strings, targets exist in the registry,
 * no self-edge, and no cycle (an old fact transitively supersedes the new one,
 * directly or through other records). Returns all issues at once so a user can
 * fix more than one reference per round trip.
 *
 * @param {{newId: string, oldIds: string[], facts: object|object[]}} input
 * @returns {{ok: boolean, issues: string[]}}
 */
export function validateSupersedes({ newId, oldIds, facts } = {}) {
  const issues = []
  if (typeof newId !== 'string' || newId.length === 0) {
    return { ok: false, issues: ['newId must be a fact id'] }
  }
  if (!Array.isArray(oldIds)) return { ok: false, issues: ['oldIds must be an array of fact ids'] }
  const map = factsObject(facts)
  const seen = new Set()
  for (const [index, oldId] of oldIds.entries()) {
    if (typeof oldId !== 'string' || oldId.length === 0) {
      issues.push(`supersedes[${index}] must be a fact id`)
      continue
    }
    if (oldId === newId) {
      issues.push('a fact cannot supersede itself')
      continue
    }
    if (seen.has(oldId)) continue
    seen.add(oldId)
    if (!map[oldId]) {
      issues.push(`supersedes target ${oldId} does not exist`)
      continue
    }
    // Cycle: the *old* fact must not already (transitively) supersede the new
    // one, otherwise the edge would close a loop.
    const chain = supersedesChain(map, oldId)
    if (chain.includes(newId)) {
      issues.push(`superseding ${oldId} would create a cycle (${oldId} already supersedes ${newId})`)
    }
  }
  return { ok: issues.length === 0, issues }
}

/**
 * Apply a supersede edge to cloned records.
 *
 * The old fact becomes terminal `superseded` (it is kept for history), and the
 * new fact records the old id in `supersedes`. The caller persists both records
 * and is responsible for revision bumps. `now` is an ISO timestamp so the
 * helper stays deterministic in tests.
 *
 * @param {{oldFact: object, newFact: object, now: string}} input
 * @returns {{oldFact: object, newFact: object}}
 */
export function resolveSupersede({ oldFact, newFact, now } = {}) {
  if (!oldFact || !newFact) throw new TypeError('resolveSupersede requires oldFact and newFact')
  const stamp = typeof now === 'string' ? now : new Date().toISOString()
  const nextNew = cloneJson(newFact)
  const supersedes = Array.isArray(nextNew.supersedes) ? nextNew.supersedes.slice() : []
  if (!supersedes.includes(oldFact.factId)) supersedes.push(oldFact.factId)
  nextNew.supersedes = supersedes
  nextNew.updatedAt = stamp

  const nextOld = cloneJson(oldFact)
  nextOld.status = 'superseded'
  nextOld.updatedAt = stamp
  const reasons = Array.isArray(nextOld.verificationReasons) ? nextOld.verificationReasons.slice() : []
  const note = `superseded by ${newFact.factId}`
  if (!reasons.includes(note) && reasons.length < 16) reasons.push(note)
  nextOld.verificationReasons = reasons

  return { oldFact: nextOld, newFact: nextNew }
}

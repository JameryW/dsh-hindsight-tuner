/**
 * The Fact Registry: the only supported way to read or change stored facts.
 *
 * Layering, from the bottom up:
 *
 *   store.js      bytes on disk, lock, CAS, corruption handling
 *   registry.js   lifecycle rules (this file): dedupe, revisions, status
 *                 transitions, supersede edges, journal events
 *   promotion.js  whether evidence proves the claim
 *   invalidation.js whether the world moved under the claim
 *
 * The registry is intentionally a *foundation*: it never injects a fact into a
 * model prompt, never extracts facts from a model turn, and never executes a
 * command. Facts enter only through `add()` (wired to a tool/command later) and
 * become `verified` only through `promote()`, which calls an injected validator
 * registry — there is no "task succeeded, therefore verified" path.
 *
 * Concurrency model: every mutation runs inside `store.mutate()`, so all reads
 * and writes of one mutation see a single consistent snapshot under the file
 * lock. Per-fact `expectedRevision` options provide optimistic concurrency for
 * callers that hold a record across an await (promotion, an interactive edit):
 * a stale revision raises `FactConflictError.currentRevision` instead of
 * overwriting a newer fact.
 *
 * Journaling is injected (`onEvent(event, payload)`, default no-op) rather than
 * importing `lib/log.js`: the registry stays testable without a DSH home, and
 * the caller decides what is worth persisting. Payloads carry ids/status/counts
 * only — never claim text or evidence URIs, because the journal is diagnostics,
 * not a second copy of model memory.
 */

import {
  FACT_STATUSES,
  FACT_TYPES,
  FactConflictError,
  FactLimitError,
  FactValidationError,
  canTransitionStatus,
  createFactRecord,
  factIdFor,
  isTerminalStatus,
  normalizeFactInput,
} from './model.js'
import { findDuplicate, resolveSupersede, validateSupersedes } from './conflict.js'
import { DETACHED_FACT_STORE, GET_FACT_FAST, cloneJson } from './store.js'
import { normalizePruneOptions, planFactPrune } from './pruning.js'
import {
  PROMOTION_POLICY,
  PROMOTION_POLICY_VERSION,
  evaluatePromotion,
  validatorIdsFromReport,
} from './promotion.js'

const DEFAULT_MAX_FACTS = 500
const MAX_REASONS = 16
const MAX_REASON_CHARS = 240
const UPDATE_KEYS = Object.freeze([
  'type', 'claim', 'scope', 'validity', 'evidenceRefs', 'sourceMemoryIds', 'supersedes', 'status',
])
const IMMUTABLE_KEYS = Object.freeze(['factId', 'revision', 'createdAt', 'updatedAt'])
const VERIFICATION_KEYS = Object.freeze(['verificationMethod', 'verifiedAt', 'verificationReasons'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clip(text, limit = MAX_REASON_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function normalizeFilterValue(value) {
  if (Array.isArray(value)) return value.map((entry) => String(entry))
  if (typeof value === 'string') return [value]
  return null
}

/**
 * Create a registry over a (usually file) store.
 *
 * @param {object} options
 * @param {{load: Function, mutate: Function, save?: Function}} options.store
 * @param {() => number} [options.clock] ms clock, injectable for deterministic timestamps
 * @param {number} [options.maxFacts] fact count limit (default 500)
 * @param {(event: string, payload: object) => void} [options.onEvent] journal hook; must not throw/block
 */
export function createFactRegistry(options = {}) {
  const store = options.store
  if (!store || typeof store.load !== 'function' || typeof store.mutate !== 'function') {
    throw new TypeError('createFactRegistry requires a store with load() and mutate()')
  }
  const clock = typeof options.clock === 'function' ? options.clock : Date.now
  const nowIso = () => new Date(clock()).toISOString()
  const maxFacts = Number.isSafeInteger(options.maxFacts) && options.maxFacts > 0
    ? options.maxFacts
    : DEFAULT_MAX_FACTS
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {}
  const storeIsDetached = Boolean(store[DETACHED_FACT_STORE])
  const storeGetFast = typeof store[GET_FACT_FAST] === 'function' ? store[GET_FACT_FAST] : null
  const detachRecord = (record) => (storeIsDetached ? record : cloneJson(record))

  /** Journal hooks are observational: losing a row must never fail a write. */
  function emit(event, payload) {
    try {
      onEvent(event, payload)
    } catch {
      // Diagnostics only.
    }
  }

  function assertNotFull(facts) {
    const total = Object.keys(facts).length
    if (total >= maxFacts) {
      throw new FactLimitError(
        `fact registry is full (${total} facts, limit ${maxFacts}); invalidate or remove facts before adding`,
        { limit: maxFacts, actual: total },
      )
    }
  }

  function requireFact(facts, factId) {
    if (typeof factId !== 'string' || factId.trim() === '') {
      throw new FactValidationError('factId must be a non-empty string')
    }
    const record = facts[factId]
    if (!record) throw new FactValidationError(`fact ${factId} does not exist`)
    return record
  }

  function bump(record, now) {
    record.revision += 1
    record.updatedAt = now
    return record
  }

  function appendReason(record, reason) {
    const reasons = Array.isArray(record.verificationReasons) ? record.verificationReasons.slice() : []
    if (reason && !reasons.includes(reason) && reasons.length < MAX_REASONS) reasons.push(clip(reason))
    record.verificationReasons = reasons
  }

  function summary(record) {
    return {
      factId: record.factId,
      revision: record.revision,
      type: record.type,
      status: record.status,
      projectId: record.scope?.projectId ?? null,
    }
  }

  /**
   * Store one new fact.
   *
   * Dedupe happens under the lock, so two concurrent `add()` calls with the same
   * claim produce one record and one `FactConflictError(kind:'duplicate')`; the
   * loser can treat that as "already stored" rather than an error. The fact
   * always starts as `candidate` revision 1.
   */
  function add(input) {
    const normalized = normalizeFactInput(input)
    let addedId = null
    const state = store.mutate((draft) => {
      // Dedupe first: re-adding an existing fact is idempotent even when the
      // registry is full, and the caller should see the duplicate signal rather
      // than a misleading "full" error.
      const duplicate = findDuplicate(draft.facts, normalized)
      if (duplicate) {
        throw new FactConflictError(
          `an equivalent fact already exists in this scope: ${duplicate.factId}`,
          { kind: 'duplicate', factId: duplicate.factId, currentRevision: duplicate.revision },
        )
      }
      assertNotFull(draft.facts)
      const factId = factIdFor(normalized, { taken: Object.keys(draft.facts) })
      if (normalized.supersedes.length > 0) {
        const check = validateSupersedes({ newId: factId, oldIds: normalized.supersedes, facts: draft.facts })
        if (!check.ok) throw new FactValidationError(`invalid supersedes: ${check.issues.join('; ')}`, check.issues)
      }
      const record = createFactRecord(normalized, { factId, now: nowIso() })
      draft.facts[factId] = record
      addedId = factId
    })
    const record = detachRecord(state.facts[addedId])
    emit('fact_added', summary(record))
    return record
  }

  /** Read one fact, or null when it does not exist. */
  function get(factId) {
    if (typeof factId !== 'string' || factId.trim() === '') return null
    if (storeGetFast) return storeGetFast(factId)
    const state = store.load()
    const record = state.facts[factId]
    return record ? cloneJson(record) : null
  }

  /**
   * List facts, deterministically ordered by `createdAt` then `factId`.
   *
   * Filters: `status` and `type` (string or array), scope fields
   * (`tenantId`/`projectId`/`branch`/`taskId`, exact), and `path` (evidence URI
   * equal to, or under, the given repository-relative path). No filter means
   * every fact, including terminal history.
   */
  function list(filter = {}) {
    if (!isPlainObject(filter)) throw new FactValidationError('list(filter) must be an object')
    const statuses = normalizeFilterValue(filter.status)
    const types = normalizeFilterValue(filter.type)
    const state = store.load()
    const rows = Object.values(state.facts).filter((record) => {
      if (statuses && !statuses.includes(record.status)) return false
      if (types && !types.includes(record.type)) return false
      if (filter.tenantId !== undefined && record.scope?.tenantId !== filter.tenantId) return false
      if (filter.projectId !== undefined && record.scope?.projectId !== filter.projectId) return false
      if (filter.branch !== undefined && record.scope?.branch !== filter.branch) return false
      if (filter.taskId !== undefined && record.scope?.taskId !== filter.taskId) return false
      if (typeof filter.path === 'string' && filter.path !== '') {
        const wanted = filter.path.replace(/\\/g, '/').replace(/\/+$/, '')
        const matches = (record.evidenceRefs ?? []).some((ref) => {
          if (typeof ref?.uri !== 'string') return false
          const uri = ref.uri.replace(/\\/g, '/')
          return uri === wanted || uri.startsWith(`${wanted}/`)
        })
        if (!matches) return false
      }
      return true
    })
    rows.sort((left, right) =>
      String(left.createdAt).localeCompare(String(right.createdAt)) || left.factId.localeCompare(right.factId))
    return storeIsDetached ? rows : rows.map((record) => cloneJson(record))
  }

  /**
   * Edit one fact's content, with per-fact CAS.
   *
   * `verificationMethod`/`verifiedAt`/`verificationReasons` are owned by
   * `promote()` and rejected here; `status:'verified'` is rejected for the same
   * reason. Other statuses may be set through `update` only when the transition
   * is legal, and an edit to claim/type/scope/evidence downgrades a previously
   * verified fact to `unverified` so old verification cannot silently cover new
   * evidence.
   *
   * @param {string} factId
   * @param {object} patch
   * @param {{expectedRevision?: number}} [options]
   */
  function update(factId, patch, { expectedRevision } = {}) {
    if (!isPlainObject(patch)) throw new FactValidationError('update(factId, patch) requires a patch object')
    for (const key of Object.keys(patch)) {
      if (IMMUTABLE_KEYS.includes(key)) {
        throw new FactValidationError(`cannot update immutable field "${key}" on a fact`)
      }
      if (VERIFICATION_KEYS.includes(key)) {
        throw new FactValidationError(`cannot update "${key}" directly; verification fields are owned by promote()`)
      }
      if (!UPDATE_KEYS.includes(key)) {
        throw new FactValidationError(`cannot update unknown fact field "${key}" (allowed: ${UPDATE_KEYS.join(', ')})`)
      }
    }
    if (patch.status === 'verified') {
      throw new FactValidationError(
        'cannot mark a fact verified through update; run promote() with a validator registry',
      )
    }

    const changedFields = []
    const state = store.mutate((draft) => {
      const record = requireFact(draft.facts, factId)
      if (isTerminalStatus(record.status)) {
        throw new FactValidationError(`cannot edit a terminal (${record.status}) fact; create a new fact instead`)
      }
      if (expectedRevision !== undefined && expectedRevision !== null) {
        if (record.revision !== expectedRevision) {
          throw new FactConflictError(
            `fact ${factId} changed since revision ${expectedRevision} (current revision ${record.revision}); reload and retry`,
            { kind: 'cas', factId, currentRevision: record.revision, expectedRevision },
          )
        }
      }

      const mergedInput = {
        type: patch.type ?? record.type,
        claim: patch.claim ?? record.claim,
        scope: patch.scope === undefined ? record.scope : { ...record.scope, ...patch.scope },
        validity: patch.validity === undefined ? record.validity : { ...record.validity, ...patch.validity },
        evidenceRefs: patch.evidenceRefs ?? record.evidenceRefs,
        sourceMemoryIds: patch.sourceMemoryIds ?? record.sourceMemoryIds,
        supersedes: patch.supersedes ?? record.supersedes,
      }
      const normalized = normalizeFactInput(mergedInput)

      let nextStatus = patch.status ?? record.status
      if (nextStatus !== record.status) {
        if (isTerminalStatus(record.status)) {
          throw new FactValidationError(`cannot change status of a terminal (${record.status}) fact`)
        }
        if (!canTransitionStatus(record.status, nextStatus)) {
          throw new FactValidationError(`illegal fact status transition: ${record.status} -> ${nextStatus}`)
        }
      }

      // Identity-bearing changes are a new assertion: verification of the old
      // text/evidence must not carry over.
      const identityChanged = !sameJson(normalized.claim, record.claim)
        || normalized.type !== record.type
        || !sameJson(normalized.scope, record.scope)
        || !sameJson(normalized.evidenceRefs, record.evidenceRefs)
        || !sameJson(normalized.validity, record.validity)
        || !sameJson(normalized.supersedes, record.supersedes)
      if (identityChanged && patch.status === undefined && record.status === 'verified') {
        nextStatus = 'unverified'
        appendReason(record, 'verification reset: claim or evidence changed')
        changedFields.push('status')
      }

      if (identityChanged) {
        const duplicate = findDuplicate(draft.facts, normalized, { excludeFactId: factId })
        if (duplicate) {
          throw new FactConflictError(
            `another fact already asserts this claim in the same scope: ${duplicate.factId}`,
            { kind: 'duplicate', factId: duplicate.factId, currentRevision: duplicate.revision },
          )
        }
      }
      if (patch.supersedes !== undefined) {
        const check = validateSupersedes({ newId: factId, oldIds: normalized.supersedes, facts: draft.facts })
        if (!check.ok) throw new FactValidationError(`invalid supersedes: ${check.issues.join('; ')}`, check.issues)
      }

      record.type = normalized.type
      record.claim = normalized.claim
      record.scope = normalized.scope
      record.validity = normalized.validity
      record.evidenceRefs = normalized.evidenceRefs
      record.sourceMemoryIds = normalized.sourceMemoryIds
      record.supersedes = normalized.supersedes
      record.status = nextStatus
      // verifiedAt/verificationMethod are never trusted across an edit or a
      // manual status change; they are re-established by promote().
      record.verifiedAt = null
      if (identityChanged || nextStatus !== 'verified') record.verificationMethod = null
      bump(record, nowIso())

      for (const key of Object.keys(patch)) {
        if (key === 'status' && nextStatus === record.status) continue
        if (!changedFields.includes(key)) changedFields.push(key)
      }
    })

    const record = detachRecord(state.facts[factId])
    emit('fact_updated', { ...summary(record), fields: changedFields.sort() })
    return record
  }

  /**
   * Mark a fact invalidated (manual action or `applyValidity()`).
   *
   * Idempotent for an already-invalidated fact; superseded facts are terminal
   * and cannot be invalidated (the successor already replaced them).
   */
  function invalidate(factId, { reason = 'manual-invalidation', commit, expectedRevision } = {}) {
    const note = clip(reason || 'manual-invalidation')
    if (typeof reason !== 'undefined' && reason !== null && typeof reason !== 'string') {
      throw new FactValidationError('invalidate reason must be a string')
    }
    if (commit !== undefined && commit !== null && (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit))) {
      throw new FactValidationError('invalidate commit must be a 7-64 character hexadecimal Git commit sha')
    }
    let applied = false
    const state = store.mutate((draft) => {
      const record = requireFact(draft.facts, factId)
      // Already invalidated is the desired end state: return `false` so the
      // store does not bump a revision for a no-op.
      if (record.status === 'invalidated') return false
      if (isTerminalStatus(record.status)) {
        throw new FactValidationError(`cannot invalidate a ${record.status} fact; create a new fact instead`)
      }
      if (expectedRevision !== undefined && expectedRevision !== null && record.revision !== expectedRevision) {
        throw new FactConflictError(
          `fact ${factId} changed since revision ${expectedRevision} (current revision ${record.revision}); reload and retry`,
          { kind: 'cas', factId, currentRevision: record.revision, expectedRevision },
        )
      }
      record.status = 'invalidated'
      if (typeof commit === 'string') record.validity.invalidatedAtCommit = commit.toLowerCase()
      appendReason(record, note)
      bump(record, nowIso())
      applied = true
    })
    const record = detachRecord(state.facts[factId])
    if (applied) emit('fact_invalidated', { ...summary(record), reason: note })
    return record
  }

  /**
   * Declare that `newId` supersedes `oldId`.
   *
   * The old fact becomes terminal `superseded`; the new fact records the old id
   * in `supersedes`. Self-edges, unknown targets, double supersession and cycles
   * are rejected before anything is written. A fact cannot be superseded twice:
   * a second successor would make "current" ambiguous.
   */
  function supersede(oldId, newId, { expectedRevision } = {}) {
    if (oldId === newId) throw new FactValidationError('a fact cannot supersede itself')
    let applied = false
    const state = store.mutate((draft) => {
      const oldRecord = requireFact(draft.facts, oldId)
      const newRecord = requireFact(draft.facts, newId)
      if (isTerminalStatus(newRecord.status)) {
        throw new FactValidationError(`cannot supersede ${oldId} with a ${newRecord.status} fact`)
      }
      if (oldRecord.status === 'superseded') {
        const existing = Object.values(draft.facts).find((record) =>
          Array.isArray(record.supersedes) && record.supersedes.includes(oldId))
        if (existing && existing.factId === newId) return false
        throw new FactValidationError(
          `fact ${oldId} is already superseded${existing ? ` by ${existing.factId}` : ''}`,
        )
      }
      if (isTerminalStatus(oldRecord.status)) {
        throw new FactValidationError(`cannot supersede a ${oldRecord.status} fact`)
      }
      if (expectedRevision !== undefined && expectedRevision !== null && oldRecord.revision !== expectedRevision) {
        throw new FactConflictError(
          `fact ${oldId} changed since revision ${expectedRevision} (current revision ${oldRecord.revision}); reload and retry`,
          { kind: 'cas', factId: oldId, currentRevision: oldRecord.revision, expectedRevision },
        )
      }
      const check = validateSupersedes({ newId, oldIds: [oldId], facts: draft.facts })
      if (!check.ok) throw new FactValidationError(`invalid supersede: ${check.issues.join('; ')}`, check.issues)
      const resolved = resolveSupersede({ oldFact: oldRecord, newFact: newRecord, now: nowIso() })
      bump(resolved.oldFact, resolved.oldFact.updatedAt)
      bump(resolved.newFact, resolved.newFact.updatedAt)
      draft.facts[oldId] = resolved.oldFact
      draft.facts[newId] = resolved.newFact
      applied = true
    })
    const oldFact = detachRecord(state.facts[oldId])
    const newFact = detachRecord(state.facts[newId])
    if (applied) emit('fact_superseded', { oldFactId: oldId, newFactId: newId })
    return { oldFact, newFact }
  }

  function terminalPromotion(fact) {
    return {
      factId: fact.factId,
      status: fact.status,
      reasons: [`fact is ${fact.status}; terminal facts cannot be promoted`],
      coverage: { total: 0, passed: 0, failed: 0, unknown: 0, percent: 0 },
      requiredEvidence: (PROMOTION_POLICY[fact.type] ?? []).slice(),
      policyVersion: PROMOTION_POLICY_VERSION,
      decidedAt: nowIso(),
      evidence: [],
      applied: false,
      fact: detachRecord(fact),
    }
  }

  /**
   * Run injected validators and apply the promotion decision.
   *
   * `validators` must expose `validateAll(fact, context)` (the contract of
   * `lib/validators/registry.js`; injected so this module does not import it).
   * If the registry throws, every evidence ref is treated as unknown with the
   * thrown error as the reason — a validator crash must never promote a fact.
   *
   * The validator call is asynchronous and runs *before* the store lock is
   * taken; the actual status write re-checks the fact revision and retries once
   * if another process edited the fact meanwhile.
   */
  async function promote(factId, { validators, context = {}, expectedRevision } = {}) {
    if (!validators || typeof validators.validateAll !== 'function') {
      throw new FactValidationError('promote() requires a validator registry exposing validateAll(fact, context)')
    }
    let lastConflict = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = store.load()
      const fact = requireFact(state.facts, factId)
      if (expectedRevision !== undefined && expectedRevision !== null && fact.revision !== expectedRevision) {
        throw new FactConflictError(
          `fact ${factId} changed since revision ${expectedRevision} (current revision ${fact.revision}); reload and retry`,
          { kind: 'cas', factId, currentRevision: fact.revision, expectedRevision },
        )
      }
      if (isTerminalStatus(fact.status)) return terminalPromotion(fact)

      let report
      try {
        report = await validators.validateAll(cloneJson(fact), context)
      } catch (error) {
        const detail = clip(error?.message ?? error, 160)
        const unknownRefs = (fact.evidenceRefs ?? []).map((ref, index) => ({
          index,
          type: ref?.type ?? null,
          status: 'unknown',
          validatorId: 'validator-registry',
          method: 'error',
          details: `validator registry threw: ${detail}`,
        }))
        report = {
          results: [],
          coverage: {
            total: unknownRefs.length,
            passed: 0,
            failed: 0,
            unknown: unknownRefs.length,
            evidenceRefs: unknownRefs,
          },
          allPassed: false,
          anyFailed: false,
          unknowns: unknownRefs.length,
        }
      }

      const decision = evaluatePromotion(fact, { validationResults: report, now: clock() })
      const validatorIds = validatorIdsFromReport(report)
      const verificationMethod = validatorIds.length > 0
        ? `${decision.policyVersion};validators=${validatorIds.join(',')}`
        : decision.policyVersion
      const reasons = decision.reasons.slice(0, MAX_REASONS)

      const unchanged = fact.status === decision.status
        && fact.verificationMethod === verificationMethod
        && sameJson(fact.verificationReasons, reasons)
      if (unchanged) {
        return {
          factId,
          ...decision,
          verificationMethod,
          applied: false,
          fact: detachRecord(fact),
        }
      }

      const casRevision = fact.revision
      try {
        const written = store.mutate((draft) => {
          const record = requireFact(draft.facts, factId)
          if (record.revision !== casRevision) {
            throw new FactConflictError(
              `fact ${factId} changed while it was being validated (current revision ${record.revision}); retrying`,
              { kind: 'cas', factId, currentRevision: record.revision, expectedRevision: casRevision },
            )
          }
          if (isTerminalStatus(record.status)) {
            throw new FactConflictError(
              `fact ${factId} became ${record.status} while it was being validated`,
              { kind: 'cas', factId, currentRevision: record.revision, expectedRevision: casRevision },
            )
          }
          if (!canTransitionStatus(record.status, decision.status)) {
            throw new FactValidationError(
              `illegal fact status transition: ${record.status} -> ${decision.status}`,
            )
          }
          record.status = decision.status
          record.verificationMethod = verificationMethod
          record.verifiedAt = decision.status === 'verified' ? decision.decidedAt : null
          record.verificationReasons = reasons
          bump(record, nowIso())
        })
        const record = detachRecord(written.facts[factId])
        emit('fact_promoted', {
          ...summary(record),
          coverage: decision.coverage,
          validatorIds,
        })
        return {
          factId,
          ...decision,
          verificationMethod,
          applied: true,
          fact: record,
        }
      } catch (error) {
        if (error instanceof FactConflictError && attempt === 0) {
          lastConflict = error
          continue
        }
        throw error
      }
    }
    throw lastConflict ?? new FactConflictError(`could not promote fact ${factId} after retrying`)
  }

  function normalizeValidityResults(report) {
    if (Array.isArray(report)) return report
    if (report && typeof report === 'object' && Array.isArray(report.results)) return report.results
    throw new FactValidationError('applyValidity(report) requires an invalidation report with a results array')
  }

  /**
   * Apply an `invalidation.evaluateValidity()` report.
   *
   * Only `invalidated`/`expired` entries write anything: a "valid" result never
   * promotes a fact (validity checks only invalidate), and an "unknown" result
   * leaves the status untouched so a coverage gap cannot be mistaken for proof.
   * Entries whose `factRevision` no longer matches are skipped and must be
   * re-checked rather than applied to newer evidence.
   */
  function applyValidity(report, { expectedRevision } = {}) {
    const results = normalizeValidityResults(report)
    const checkedAt = typeof report?.checkedAt === 'string' ? report.checkedAt : nowIso()
    const applied = []
    const unchanged = []
    const skipped = []

    const state = store.load()
    if (expectedRevision !== undefined && expectedRevision !== null && state.revision !== expectedRevision) {
      throw new FactConflictError(
        `fact registry changed since revision ${expectedRevision} (current revision ${state.revision}); re-run validity checks`,
        { kind: 'cas', currentRevision: state.revision, expectedRevision },
      )
    }
    for (const result of results) {
      const factId = typeof result?.factId === 'string' ? result.factId : null
      if (!factId) {
        skipped.push({ factId: null, reason: 'result has no factId' })
        continue
      }
      const record = state.facts[factId]
      if (!record) {
        skipped.push({ factId, reason: 'fact no longer exists' })
        continue
      }
      if (isTerminalStatus(record.status)) {
        unchanged.push(factId)
        continue
      }
      if (result.status !== 'invalidated' && result.status !== 'expired') {
        unchanged.push(factId)
        continue
      }
      if (Number.isInteger(result.factRevision) && result.factRevision !== record.revision) {
        skipped.push({ factId, reason: 'fact changed after the validity check; re-run it' })
        continue
      }
      applied.push(result)
    }

    if (applied.length === 0) {
      return { checkedAt, applied: [], unchanged, skipped, revision: state.revision }
    }

    const appliedNow = []
    const changedDuringBatch = []
    const writtenState = store.mutate((draft) => {
      for (const result of applied) {
        const record = draft.facts[result.factId]
        if (!record || isTerminalStatus(record.status)) continue
        if (Number.isInteger(result.factRevision) && result.factRevision !== record.revision) {
          // The fact was edited between evaluation and application: applying
          // the old verdict to new evidence would invalidate the wrong thing.
          changedDuringBatch.push({ factId: result.factId, reason: 'fact changed after the validity check; re-run it' })
          continue
        }
        const expired = result.status === 'expired'
        const reasons = Array.isArray(result.reasons) ? result.reasons.filter((entry) => typeof entry === 'string') : []
        const note = expired ? 'expired' : clip(reasons.join('; ') || 'invalidated')
        record.status = 'invalidated'
        appendReason(record, note)
        bump(record, nowIso())
        appliedNow.push({ factId: result.factId, status: result.status })
      }
      if (appliedNow.length === 0) return false
    }, { expectedRevision: state.revision })
    const finalSkipped = skipped.concat(changedDuringBatch)
    if (appliedNow.length > 0) {
      emit('facts_validity_applied', {
        checkedAt,
        applied: appliedNow.length,
        unchanged: unchanged.length,
        skipped: finalSkipped.length,
        revision: writtenState.revision,
      })
    }
    return {
      checkedAt,
      applied: appliedNow,
      unchanged,
      skipped: finalSkipped,
      revision: writtenState.revision,
    }
  }

  /**
   * Delete safe-to-remove terminal facts, dry-run by default.
   *
   * `dryRun:true` (the default) loads and plans only; it writes nothing and does
   * not bump the revision. A real run re-plans **inside** `store.mutate()` and
   * deletes exactly the planned candidate ids, so a fact that gained a retained
   * referrer between preview and apply is protected by the fresh plan instead of
   * becoming a dangling `supersedes` target. A no-op returns the current state
   * unchanged (no revision bump, no event). Only `onEvent('fact_pruned',{count})`
   * is emitted, after a successful real removal; payloads carry no claims.
   *
   * Invalid options throw `FactValidationError`; store/lock/corruption errors
   * propagate unchanged (the caller must see why nothing was deleted).
   *
   * @param {{now?: number|Date|string, olderThanDays?: number, statuses?: string[]|string, limit?: number, dryRun?: boolean}} [options]
   * @returns {{
   *   ok: boolean,
   *   dryRun: boolean,
   *   revision: number,
   *   planned: object[],
   *   removed: string[],
   *   protected: Array<{factId: string, reason: string}>,
   *   skippedByStatus: number,
   *   skippedByAge: number,
   *   droppedByLimit: number,
   *   total: number,
   *   terminal: number,
   *   statuses: string[],
   *   olderThanDays: number,
   *   cutoff: string,
   *   limit: number,
   *   errors: string[],
   * }}
   */
  function prune({ now, olderThanDays, statuses, limit, dryRun = true } = {}) {
    if (typeof dryRun !== 'boolean') {
      throw new FactValidationError('prune: dryRun must be a boolean')
    }
    // Normalize once so preview and apply share one cutoff instant instead of
    // each sampling the clock separately. `nowMs` is passed to the planner.
    const normalized = normalizePruneOptions({ now, olderThanDays, statuses, limit })
    const planOptions = {
      now: normalized.nowMs,
      olderThanDays: normalized.olderThanDays,
      statuses: normalized.statuses,
      limit: normalized.limit,
    }
    if (dryRun) {
      const state = store.load()
      const plan = planFactPrune(state, planOptions)
      return {
        ok: true,
        dryRun: true,
        revision: state.revision,
        ...plan,
        planned: plan.candidates,
        removed: [],
      }
    }
    let appliedPlan = null
    const writtenState = store.mutate((draft) => {
      // Re-plan under the lock: chain protection must use the facts that will
      // actually remain after this write, not the preview's copy.
      appliedPlan = planFactPrune(draft, planOptions)
      const ids = appliedPlan.candidates.map((entry) => entry.factId)
      if (ids.length === 0) return false
      for (const factId of ids) delete draft.facts[factId]
    })
    if (appliedPlan.candidates.length > 0) {
      emit('fact_pruned', { count: appliedPlan.candidates.length })
    }
    return {
      ok: true,
      dryRun: false,
      revision: writtenState.revision,
      ...appliedPlan,
      planned: appliedPlan.candidates,
      removed: appliedPlan.candidates.map((entry) => entry.factId),
    }
  }

  /**
   * Full, deterministic registry snapshot.
   *
   * `facts` is keyed by fact id in sorted order and includes terminal history;
   * `counts` is fully populated (zero rows included) so a report does not vary
   * by which statuses happen to exist.
   */
  function snapshot() {
    const state = store.load()
    const facts = {}
    for (const factId of Object.keys(state.facts).sort()) facts[factId] = detachRecord(state.facts[factId])
    const byStatus = {}
    for (const status of FACT_STATUSES) byStatus[status] = 0
    const byType = {}
    for (const type of FACT_TYPES) byType[type] = 0
    for (const record of Object.values(facts)) {
      byStatus[record.status] = (byStatus[record.status] ?? 0) + 1
      byType[record.type] = (byType[record.type] ?? 0) + 1
    }
    return {
      schema: state.schema,
      revision: state.revision,
      updatedAt: state.updatedAt,
      facts,
      counts: {
        total: Object.keys(facts).length,
        byStatus,
        byType,
      },
    }
  }

  /** Read-only diagnostic view of the backing store (never throws). */
  function status() {
    if (typeof store.status === 'function') return store.status()
    return { ok: true, path: store.path ?? null }
  }

  return {
    add,
    get,
    list,
    update,
    invalidate,
    supersede,
    promote,
    applyValidity,
    prune,
    snapshot,
    status,
    maxFacts,
  }
}

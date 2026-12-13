/**
 * The Fact Registry record model.
 *
 * A *fact* is a small, structured claim about a project (a convention, an
 * architectural constraint, a decision…) that is only as trustworthy as the
 * evidence attached to it. This module owns the vocabulary and the validation
 * rules for that record and nothing else: no disk I/O, no Git, no validation
 * of the evidence itself (that is `lib/validators/**` and promotion policy).
 *
 * Keeping the model pure matters for three consumers:
 *
 * - the durable store (`store.js`) refuses to persist a record that this module
 *   rejects, so a corrupt or hand-edited registry file fails loudly instead of
 *   quietly feeding wrong facts to later turns;
 * - the promotion policy (`promotion.js`) needs canonical claim hashes and
 *   evidence types to decide whether evidence actually supports a claim;
 * - the native tool / `/hindsight facts` command (wired later) needs the exact
 *   same rules for user input, so an error a user sees there is the same one
 *   the registry would raise.
 *
 * Design rules, each of which exists because the alternative loses data or
 * invents trust:
 *
 * - `claimHash` is content-addressed over the *normalised* claim (NFKC, all
 *   whitespace collapsed to single spaces, trimmed). Two spellings of the same
 *   sentence therefore deduplicate to one fact, while case is preserved: "Use
 *   ESM" and "use esm" can genuinely mean different conventions.
 * - `factId` is stable and derived: `fact-` + the first 16 hex chars of
 *   sha256(projectId NUL type NUL claimHash). It is *not* random, so a retried
 *   add after a crash deduplicates instead of creating a second record.
 * - Claims are bounded (1..2000 code points, no control characters besides
 *   whitespace). Facts are model memory: an unbounded claim is a prompt
 *   injection surface.
 * - `evidenceRefs` are bounded (at most 8) and each ref is shape-checked
 *   strictly; a ref with a typo would otherwise be silently ignored by a
 *   validator and count as "no evidence needed", the worst possible failure.
 */

import { createHash } from 'node:crypto'

/** Persisted registry schema id; bump only with a migration. */
export const FACT_REGISTRY_SCHEMA = 'dsh-hindsight-tuner/fact-registry@1'

/** The claim kinds the registry understands. */
export const FACT_TYPES = Object.freeze([
  'preference',
  'convention',
  'architecture-fact',
  'experience',
  'procedure',
  'decision',
  'hypothesis',
])

/**
 * Lifecycle statuses.
 *
 * `candidate` — stored, not yet evaluated against evidence.
 * `verified`  — every evidence ref passed and the type policy was met.
 * `unverified` — promotion ran but could not establish the claim (unknown
 *                evidence, unmet/absent policy evidence); it is *not* wrong,
 *                only unproven.
 * `quarantined` — at least one validator reported a hard failure. The fact is
 *                retained for audit but must never be injected as truth.
 * `superseded` / `invalidated` — terminal; kept so historical references and
 *                the supersede chain stay resolvable.
 */
export const FACT_STATUSES = Object.freeze([
  'candidate',
  'verified',
  'unverified',
  'quarantined',
  'superseded',
  'invalidated',
])

/** Evidence kinds. Only types a validator can actually check belong here. */
export const EVIDENCE_TYPES = Object.freeze([
  'git-diff',
  'test-result',
  'source-code',
  'runtime-trace',
  'user-confirmation',
  'formal-proof',
  'config-value',
])

/** Statuses after which a fact is history and must not change again. */
export const TERMINAL_FACT_STATUSES = Object.freeze(['superseded', 'invalidated'])

/**
 * Allowed status transitions. Terminal statuses only accept themselves.
 *
 * `verified -> unverified` is deliberate: re-running promotion on a verified
 * fact must be able to record that the available evidence no longer proves the
 * claim (a validator that used to pass now returns unknown) without pretending
 * the old verification still holds. Resurrection from `invalidated` is not
 * allowed — a changed world should produce a new fact with new evidence.
 */
export const FACT_STATUS_TRANSITIONS = Object.freeze({
  candidate: Object.freeze(['candidate', 'verified', 'unverified', 'quarantined', 'superseded', 'invalidated']),
  unverified: Object.freeze(['unverified', 'verified', 'quarantined', 'superseded', 'invalidated']),
  verified: Object.freeze(['verified', 'unverified', 'quarantined', 'superseded', 'invalidated']),
  quarantined: Object.freeze(['quarantined', 'unverified', 'verified', 'superseded', 'invalidated']),
  superseded: Object.freeze(['superseded']),
  invalidated: Object.freeze(['invalidated']),
})

export const MAX_CLAIM_CHARS = 2000
export const MAX_EVIDENCE_REFS = 8
export const MAX_SOURCE_MEMORY_IDS = 32
export const MAX_SUPERSEDES = 8
export const MAX_FACTS = 500
export const MAX_STORE_BYTES = 2 * 1024 * 1024

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u
const COMMIT_RE = /^[0-9a-f]{7,64}$/i
const SHA256_RE = /^[0-9a-f]{64}$/i
const FACT_ID_RE = /^fact-[0-9a-f]{16}(?:-\d+)?$/
const EVIDENCE_RESULTS = Object.freeze(['pass', 'fail', 'unknown'])
const SCOPE_KEYS = Object.freeze(['tenantId', 'projectId', 'branch', 'taskId'])
const INPUT_KEYS = Object.freeze(['type', 'claim', 'scope', 'evidenceRefs', 'sourceMemoryIds', 'supersedes', 'validity'])
const RECORD_KEYS = Object.freeze([
  'factId', 'revision', 'type', 'claim', 'scope', 'validity', 'evidenceRefs',
  'sourceMemoryIds', 'status', 'verificationMethod', 'verifiedAt', 'supersedes',
  'verificationReasons', 'createdAt', 'updatedAt',
])
const EVIDENCE_KEYS = Object.freeze(['type', 'uri', 'contentHash', 'commitSha', 'validatorId', 'result'])
const VALIDITY_KEYS = Object.freeze(['introducedAtCommit', 'invalidatedAtCommit', 'expiresAt'])

const FACT_TYPES_SET = new Set(FACT_TYPES)
const FACT_STATUSES_SET = new Set(FACT_STATUSES)
const EVIDENCE_TYPES_SET = new Set(EVIDENCE_TYPES)
const EVIDENCE_RESULTS_SET = new Set(EVIDENCE_RESULTS)
const SCOPE_KEYS_SET = new Set(SCOPE_KEYS)
const INPUT_KEYS_SET = new Set(INPUT_KEYS)
const RECORD_KEYS_SET = new Set(RECORD_KEYS)
const EVIDENCE_KEYS_SET = new Set(EVIDENCE_KEYS)
const VALIDITY_KEYS_SET = new Set(VALIDITY_KEYS)
const WHITESPACE_RE = /\s+/gu

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Base class so a caller can catch every fact-related failure at one point. */
export class FactError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, cause?: unknown}} [options]
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'FactError'
    this.code = options.code ?? 'FACT_ERROR'
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/**
 * A fact input/record that does not satisfy the model.
 *
 * `issues` carries every problem found, not only the first: repair is done by a
 * human reading the tool output, and fixing one typo per round trip is cruel.
 */
export class FactValidationError extends FactError {
  /**
   * @param {string} message
   * @param {string[]} [issues]
   */
  constructor(message, issues = []) {
    super(message, { code: 'FACT_INVALID' })
    this.name = 'FactValidationError'
    this.issues = Array.isArray(issues) ? issues.slice() : []
  }
}

/**
 * Optimistic-concurrency failure.
 *
 * Two shapes are used:
 * - `kind: 'cas'`     — a write expected a revision that is no longer current
 *   (`currentRevision` is the live value); the caller must reload and retry.
 * - `kind: 'duplicate'` — `add()` found an existing fact with the same scope,
 *   type and claim hash. This is the registry's idempotency/dedupe signal, not
 *   an I/O race; `factId` names the existing record.
 *
 * The `currentRevision` field is what a CLI needs to print "reload and retry";
 * it must never be guessed.
 */
export class FactConflictError extends FactError {
  /**
   * @param {string} message
   * @param {{kind?: 'cas'|'duplicate', currentRevision?: number|null, expectedRevision?: number|null, factId?: string|null}} [options]
   */
  constructor(message, options = {}) {
    super(message, { code: 'FACT_CONFLICT' })
    this.name = 'FactConflictError'
    this.kind = options.kind ?? 'cas'
    this.currentRevision = Number.isInteger(options.currentRevision) ? options.currentRevision : null
    this.expectedRevision = Number.isInteger(options.expectedRevision) ? options.expectedRevision : null
    this.factId = options.factId ?? null
  }
}

/**
 * A bounded resource was exhausted (max facts, max file bytes, max evidence).
 *
 * A dedicated class keeps the tool/command layer from confusing "the registry
 * is full, prune something" with "the input was wrong".
 */
export class FactLimitError extends FactError {
  /**
   * @param {string} message
   * @param {{limit?: number, actual?: number}} [options]
   */
  constructor(message, options = {}) {
    super(message, { code: 'FACT_LIMIT' })
    this.name = 'FactLimitError'
    this.limit = options.limit ?? null
    this.actual = options.actual ?? null
  }
}

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

/** Plain JSON object (not null, not an array). */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Lowercase sha256 hex of a UTF-8 string. Exported for tests/consumers. */
export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/**
 * Canonical claim text: NFKC (so full-width/combining variants dedupe), every
 * whitespace run collapsed to one space, then trimmed. Case is preserved.
 *
 * NFKC before collapsing matters: compatibility characters can expand into
 * whitespace-bearing sequences, and normalising afterwards would compare a
 * different string than the one stored.
 *
 * @param {string} claim
 * @returns {string}
 */
export function normalizeClaim(claim) {
  if (typeof claim !== 'string') {
    throw new FactValidationError('claim must be a string', ['claim must be a string'])
  }
  const len = claim.length
  if (len === 0) return ''
  let ascii = true
  let needsCollapse = false
  let prevSpace = true
  for (let i = 0; i < len; i += 1) {
    const code = claim.charCodeAt(i)
    if (code >= 0x80) {
      ascii = false
      break
    }
    if (code === 0x20) {
      if (prevSpace) needsCollapse = true
      prevSpace = true
    } else if (code >= 0x09 && code <= 0x0d) {
      needsCollapse = true
      prevSpace = true
    } else {
      prevSpace = false
    }
  }
  if (!ascii) return claim.normalize('NFKC').replace(WHITESPACE_RE, ' ').trim()
  if (!needsCollapse && !prevSpace) return claim
  return claim.replace(WHITESPACE_RE, ' ').trim()
}

/** Count Unicode code points, so an emoji claim is not charged two "chars". */
function codePointLength(text) {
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

/**
 * sha256 of the canonical claim. Stored indirectly through `factId`; dedupe
 * compares this value rather than the raw string so whitespace-only edits do
 * not create a second fact.
 *
 * @param {string} claim
 * @returns {string} 64 lowercase hex chars
 */
export function claimHash(claim) {
  return sha256Hex(normalizeClaim(claim))
}

/**
 * Deterministic scope key used by dedupe (full scope, including branch/task:
 * the same sentence can be a valid convention on `main` and wrong on a feature
 * branch, so those are different facts).
 *
 * @param {{tenantId?: string, projectId: string, branch?: string, taskId?: string}} scope
 * @returns {string}
 */
export function factScopeKey(scope) {
  const source = isPlainObject(scope) ? scope : {}
  return JSON.stringify([
    source.tenantId ?? null,
    source.projectId ?? null,
    source.branch ?? null,
    source.taskId ?? null,
  ])
}

/**
 * Stable fact id: `fact-` + first 16 hex chars of
 * sha256(projectId NUL type NUL claimHash).
 *
 * The first 16 hex chars (64 bits) are short enough to type in a command and
 * long enough that an accidental collision inside one project's 500 facts is
 * negligible. Because the input scope is part of the digest, two projects that
 * store the same convention get different ids.
 *
 * `taken` exists only for the theoretical hash collision (or the deliberate
 * same-claim-different-branch case, where the scope is not part of the id): a
 * free id is found by appending `-2`, `-3`, … The suffix is persisted as part
 * of the id, not recomputed later.
 *
 * @param {{type: string, claim?: string, claimHash?: string, scope: {projectId: string}}} input
 * @param {{taken?: Iterable<string>}} [options]
 * @returns {string}
 */
export function factIdFor(input, options = {}) {
  const scope = isPlainObject(input?.scope) ? input.scope : {}
  const projectId = typeof scope.projectId === 'string' ? scope.projectId.trim() : ''
  const type = typeof input?.type === 'string' ? input.type : ''
  const hash = typeof input?.claimHash === 'string' && SHA256_RE.test(input.claimHash)
    ? input.claimHash.toLowerCase()
    : claimHash(input?.claim)
  const base = `fact-${sha256Hex(`${projectId}\u0000${type}\u0000${hash}`).slice(0, 16)}`
  const taken = options.taken
  if (!taken) return base
  const used = taken instanceof Set ? taken : new Set(taken)
  if (!used.has(base)) return base
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const candidate = `${base}-${suffix}`
    if (!used.has(candidate)) return candidate
  }
  throw new FactLimitError(`cannot allocate a fact id for ${type} claim (hash collision space exhausted)`, {
    limit: 999,
  })
}

/** Whether a string is a terminal status. */
export function isTerminalStatus(status) {
  return TERMINAL_FACT_STATUSES.includes(status)
}

/** Whether a status change is legal for the registry. */
export function canTransitionStatus(from, to) {
  if (!FACT_STATUSES_SET.has(from) || !FACT_STATUSES_SET.has(to)) return false
  return FACT_STATUS_TRANSITIONS[from].includes(to)
}

// ---------------------------------------------------------------------------
// Validation helpers (shared by input and record validation)
// ---------------------------------------------------------------------------

function checkText(issues, label, value, { required = true, max = 256, min = 1 } = {}) {
  if (value === undefined || value === null) {
    if (required) issues.push(`${label} is required`)
    return undefined
  }
  if (typeof value !== 'string') {
    issues.push(`${label} must be a string`)
    return undefined
  }
  const trimmed = value.trim()
  if (trimmed === '' && min > 0) {
    issues.push(`${label} must not be empty`)
    return undefined
  }
  if (CONTROL_RE.test(value)) {
    issues.push(`${label} must not contain control characters`)
    return undefined
  }
  if (trimmed.length > max && codePointLength(trimmed) > max) issues.push(`${label} must be at most ${max} characters`)
  return trimmed
}

function checkCommit(issues, label, value, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) issues.push(`${label} is required`)
    return undefined
  }
  if (typeof value !== 'string' || !COMMIT_RE.test(value)) {
    issues.push(`${label} must be a 7-64 character hexadecimal Git commit sha`)
    return undefined
  }
  return value.toLowerCase()
}

function checkSha256(issues, label, value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !SHA256_RE.test(value)) {
    issues.push(`${label} must be a 64 character hexadecimal sha256 digest`)
    return undefined
  }
  return value.toLowerCase()
}

function validateScope(issues, scope, { context }) {
  if (!isPlainObject(scope)) {
    issues.push(`${context} scope must be an object`)
    return undefined
  }
  for (const key of Object.keys(scope)) {
    if (!SCOPE_KEYS_SET.has(key)) issues.push(`${context} scope has unknown field "${key}"`)
  }
  const normalized = {}
  const tenantId = checkText(issues, `${context} scope.tenantId`, scope.tenantId, { required: false, max: 200 })
  const projectId = checkText(issues, `${context} scope.projectId`, scope.projectId, { required: true, max: 200 })
  const branch = checkText(issues, `${context} scope.branch`, scope.branch, { required: false, max: 256 })
  const taskId = checkText(issues, `${context} scope.taskId`, scope.taskId, { required: false, max: 256 })
  if (tenantId) normalized.tenantId = tenantId
  if (projectId) normalized.projectId = projectId
  if (branch) normalized.branch = branch
  if (taskId) normalized.taskId = taskId
  return normalized
}

function validateValidity(issues, validity, { context, allowNull = false }) {
  if (validity === undefined || validity === null) {
    if (allowNull) return {}
    return {}
  }
  if (!isPlainObject(validity)) {
    issues.push(`${context} validity must be an object`)
    return undefined
  }
  for (const key of Object.keys(validity)) {
    if (!VALIDITY_KEYS_SET.has(key)) issues.push(`${context} validity has unknown field "${key}"`)
  }
  const normalized = {}
  const introduced = checkCommit(issues, `${context} validity.introducedAtCommit`, validity.introducedAtCommit)
  const invalidated = checkCommit(issues, `${context} validity.invalidatedAtCommit`, validity.invalidatedAtCommit)
  if (introduced) normalized.introducedAtCommit = introduced
  if (invalidated) normalized.invalidatedAtCommit = invalidated
  if (validity.expiresAt !== undefined && validity.expiresAt !== null) {
    if (!Number.isSafeInteger(validity.expiresAt) || validity.expiresAt <= 0) {
      issues.push(`${context} validity.expiresAt must be a positive integer epoch-milliseconds timestamp`)
    } else {
      normalized.expiresAt = validity.expiresAt
    }
  }
  return normalized
}

function validateEvidenceRef(issues, ref, index) {
  const context = `evidenceRefs[${index}]`
  if (!isPlainObject(ref)) {
    issues.push(`${context} must be an object`)
    return undefined
  }
  for (const key of Object.keys(ref)) {
    if (!EVIDENCE_KEYS_SET.has(key)) issues.push(`${context} has unknown field "${key}"`)
  }
  const type = ref.type
  if (typeof type !== 'string' || !EVIDENCE_TYPES_SET.has(type)) {
    issues.push(`${context}.type must be one of: ${EVIDENCE_TYPES.join(', ')}`)
  }
  const uri = checkText(issues, `${context}.uri`, ref.uri, { required: true, max: 2000 })
  const contentHash = checkSha256(issues, `${context}.contentHash`, ref.contentHash)
  const commitSha = checkCommit(issues, `${context}.commitSha`, ref.commitSha)
  const validatorId = ref.validatorId === undefined || ref.validatorId === null
    ? undefined
    : checkText(issues, `${context}.validatorId`, ref.validatorId, { required: false, max: 128 })
  let result
  if (ref.result !== undefined && ref.result !== null) {
    if (!EVIDENCE_RESULTS_SET.has(ref.result)) {
      issues.push(`${context}.result must be one of: ${EVIDENCE_RESULTS.join(', ')}`)
    } else {
      result = ref.result
    }
  }
  const normalized = { type, uri }
  if (contentHash) normalized.contentHash = contentHash
  if (commitSha) normalized.commitSha = commitSha
  if (validatorId) normalized.validatorId = validatorId
  if (result) normalized.result = result
  return normalized
}

function validateEvidenceRefs(issues, refs, { context = 'fact' } = {}) {
  if (refs === undefined || refs === null) return []
  if (!Array.isArray(refs)) {
    issues.push(`${context} evidenceRefs must be an array`)
    return []
  }
  if (refs.length > MAX_EVIDENCE_REFS) {
    issues.push(`${context} evidenceRefs must contain at most ${MAX_EVIDENCE_REFS} entries`)
  }
  const normalized = []
  for (let index = 0; index < Math.min(refs.length, MAX_EVIDENCE_REFS * 4); index += 1) {
    const issueCountBefore = issues.length
    const ref = validateEvidenceRef(issues, refs[index], index)
    // Keep the raw entry only when it was structurally sound, so a later
    // writer cannot persist a half-normalised ref after a validation failure.
    // Compare the issue count rather than prefixes: "evidenceRefs[1]" would
    // also prefix-match "evidenceRefs[10]".
    if (ref && issues.length === issueCountBefore) normalized.push(ref)
  }
  return normalized
}

function validateSourceMemoryIds(issues, ids, { context = 'fact' } = {}) {
  if (ids === undefined || ids === null) return []
  if (!Array.isArray(ids)) {
    issues.push(`${context} sourceMemoryIds must be an array`)
    return []
  }
  if (ids.length === 0) return []
  if (ids.length > MAX_SOURCE_MEMORY_IDS) {
    issues.push(`${context} sourceMemoryIds must contain at most ${MAX_SOURCE_MEMORY_IDS} entries`)
  }
  const seen = new Set()
  const normalized = []
  for (let index = 0; index < Math.min(ids.length, MAX_SOURCE_MEMORY_IDS); index += 1) {
    const value = checkText(issues, `${context} sourceMemoryIds[${index}]`, ids[index], { max: 256 })
    if (value && !seen.has(value)) {
      seen.add(value)
      normalized.push(value)
    }
  }
  return normalized
}

function validateSupersedesList(issues, ids, { context = 'fact', selfId = null } = {}) {
  if (ids === undefined || ids === null) return []
  if (!Array.isArray(ids)) {
    issues.push(`${context} supersedes must be an array`)
    return []
  }
  if (ids.length === 0) return []
  if (ids.length > MAX_SUPERSEDES) {
    issues.push(`${context} supersedes must contain at most ${MAX_SUPERSEDES} fact ids`)
  }
  const seen = new Set()
  const normalized = []
  for (let index = 0; index < Math.min(ids.length, MAX_SUPERSEDES); index += 1) {
    const value = ids[index]
    if (typeof value !== 'string' || !FACT_ID_RE.test(value)) {
      issues.push(`${context} supersedes[${index}] must be a fact id like "fact-0123456789abcdef"`)
      continue
    }
    if (value === selfId) {
      issues.push(`${context} cannot supersede itself`)
      continue
    }
    if (seen.has(value)) continue
    seen.add(value)
    normalized.push(value)
  }
  return normalized
}

// ---------------------------------------------------------------------------
// Input validation / normalisation
// ---------------------------------------------------------------------------

/**
 * Validate a fact input without throwing.
 *
 * @param {unknown} input
 * @returns {{ok: boolean, issues: string[]}}
 */
export function validateFactInput(input) {
  return collectFactInput(input).result
}

/**
 * Validate and canonicalise a fact input for `registry.add()`.
 *
 * Returns a plain object with the fields the registry persists, plus the
 * derived `claimHash` so callers can dedupe without recomputing it. The fact id
 * is *not* included: it depends on the ids already taken in the store and is
 * allocated inside the registry's lock.
 *
 * @param {unknown} input
 * @returns {object}
 * @throws {FactValidationError}
 */
export function normalizeFactInput(input) {
  const collected = collectFactInput(input)
  if (!collected.result.ok) {
    throw new FactValidationError(`invalid fact: ${collected.result.issues.join('; ')}`, collected.result.issues)
  }
  return collected.value
}

function collectFactInput(input) {
  const issues = []
  if (!isPlainObject(input)) {
    return { result: { ok: false, issues: ['fact input must be an object'] }, value: null }
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS_SET.has(key)) issues.push(`fact input has unknown field "${key}" (allowed: ${INPUT_KEYS.join(', ')})`)
  }

  const type = input.type
  if (typeof type !== 'string' || !FACT_TYPES_SET.has(type)) {
    issues.push(`type must be one of: ${FACT_TYPES.join(', ')}`)
  }

  const claim = typeof input.claim === 'string' ? normalizeClaim(input.claim) : null
  if (claim === null) {
    issues.push('claim must be a string')
  } else {
    if (claim.length === 0) issues.push('claim must not be empty')
    else if (claim.length > MAX_CLAIM_CHARS && codePointLength(claim) > MAX_CLAIM_CHARS) {
      issues.push(`claim must be at most ${MAX_CLAIM_CHARS} characters`)
    }
    if (CONTROL_RE.test(claim)) issues.push('claim must not contain control characters')
  }

  const scope = validateScope(issues, input.scope, { context: 'fact' })
  const validity = validateValidity(issues, input.validity, { context: 'fact' }) ?? {}
  const evidenceRefs = validateEvidenceRefs(issues, input.evidenceRefs, { context: 'fact' })
  const sourceMemoryIds = validateSourceMemoryIds(issues, input.sourceMemoryIds, { context: 'fact' })
  const supersedes = validateSupersedesList(issues, input.supersedes, { context: 'fact' })

  if (issues.length > 0) return { result: { ok: false, issues }, value: null }

  return {
    result: { ok: true, issues: [] },
    value: {
      type,
      claim,
      claimHash: claimHash(claim),
      scope,
      validity,
      evidenceRefs,
      sourceMemoryIds,
      supersedes,
    },
  }
}

// ---------------------------------------------------------------------------
// Record validation
// ---------------------------------------------------------------------------

/**
 * Validate a persisted fact record.
 *
 * Deliberately strict about unknown top-level fields: the registry file is
 * evidence for later turns, and a field typo (`statuss`, `verifiedAt2`) in a
 * hand-edited file would otherwise be ignored while the rest of the record
 * still looks authoritative. Add a field here first if the schema grows.
 *
 * @param {unknown} record
 * @returns {{ok: boolean, issues: string[]}}
 */
export function validateFactRecord(record) {
  const issues = []
  if (!isPlainObject(record)) {
    return { ok: false, issues: ['fact record must be an object'] }
  }
  for (const key of Object.keys(record)) {
    if (!RECORD_KEYS_SET.has(key)) issues.push(`fact record has unknown field "${key}"`)
  }

  const factId = record.factId
  if (typeof factId !== 'string' || !FACT_ID_RE.test(factId)) {
    issues.push('factId must look like "fact-0123456789abcdef" (optionally with a -2 collision suffix)')
  }
  if (!Number.isSafeInteger(record.revision) || record.revision < 1) {
    issues.push('revision must be a positive integer')
  }
  if (typeof record.type !== 'string' || !FACT_TYPES_SET.has(record.type)) {
    issues.push(`type must be one of: ${FACT_TYPES.join(', ')}`)
  }
  if (typeof record.claim !== 'string') {
    issues.push('claim must be a string')
  } else {
    const normalized = normalizeClaim(record.claim)
    if (normalized !== record.claim) issues.push('claim must be stored in normalised form (NFKC, collapsed whitespace, trimmed)')
    if (normalized.length === 0) issues.push('claim must not be empty')
    else if (normalized.length > MAX_CLAIM_CHARS && codePointLength(normalized) > MAX_CLAIM_CHARS) {
      issues.push(`claim must be at most ${MAX_CLAIM_CHARS} characters`)
    }
    if (CONTROL_RE.test(record.claim)) issues.push('claim must not contain control characters')
  }

  validateScope(issues, record.scope, { context: 'fact' })
  validateValidity(issues, record.validity, { context: 'fact' })
  validateEvidenceRefs(issues, record.evidenceRefs, { context: 'fact' })
  validateSourceMemoryIds(issues, record.sourceMemoryIds, { context: 'fact' })
  validateSupersedesList(issues, record.supersedes, {
    context: 'fact',
    selfId: typeof factId === 'string' ? factId : null,
  })

  if (typeof record.status !== 'string' || !FACT_STATUSES_SET.has(record.status)) {
    issues.push(`status must be one of: ${FACT_STATUSES.join(', ')}`)
  }

  if (record.verificationMethod !== undefined && record.verificationMethod !== null) {
    if (typeof record.verificationMethod !== 'string' || record.verificationMethod.length > 200) {
      issues.push('verificationMethod must be null or a string of at most 200 characters')
    }
  }
  if (record.verifiedAt !== undefined && record.verifiedAt !== null) {
    if (typeof record.verifiedAt !== 'string' || Number.isNaN(Date.parse(record.verifiedAt))) {
      issues.push('verifiedAt must be null or an ISO-8601 timestamp')
    }
  }
  if (record.verificationReasons !== undefined && record.verificationReasons !== null) {
    if (!Array.isArray(record.verificationReasons)) {
      issues.push('verificationReasons must be an array of short strings')
    } else {
      if (record.verificationReasons.length > 16) issues.push('verificationReasons must contain at most 16 entries')
      for (const [index, reason] of record.verificationReasons.entries()) {
        if (typeof reason !== 'string' || reason.length === 0 || reason.length > 240) {
          issues.push(`verificationReasons[${index}] must be a non-empty string of at most 240 characters`)
        }
      }
    }
  }
  for (const field of ['createdAt', 'updatedAt']) {
    if (typeof record[field] !== 'string' || Number.isNaN(Date.parse(record[field]))) {
      issues.push(`${field} must be an ISO-8601 timestamp`)
    }
  }

  return { ok: issues.length === 0, issues }
}

/**
 * Build a normalised, persistable fact record from a validated input.
 *
 * Kept in this module (not the registry) so any future importer — an eval
 * fixture loader, a migration script — produces byte-identical records.
 *
 * @param {object} input normalised input from `normalizeFactInput`
 * @param {{factId: string, now: string, status?: string}} options
 * @returns {object}
 */
export function createFactRecord(input, options) {
  const now = options?.now
  if (typeof options?.factId !== 'string') throw new FactValidationError('createFactRecord requires a factId')
  if (typeof now !== 'string') throw new FactValidationError('createFactRecord requires an ISO timestamp')
  return {
    factId: options.factId,
    revision: 1,
    type: input.type,
    claim: input.claim,
    scope: input.scope,
    validity: input.validity,
    evidenceRefs: input.evidenceRefs,
    sourceMemoryIds: input.sourceMemoryIds,
    status: options.status ?? 'candidate',
    verificationMethod: null,
    verifiedAt: null,
    supersedes: input.supersedes,
    verificationReasons: [],
    createdAt: now,
    updatedAt: now,
  }
}

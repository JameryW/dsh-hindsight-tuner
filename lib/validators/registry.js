/**
 * Validator registry: the aggregation seam that turns a Fact's evidence refs
 * into per-ref validation outcomes.
 *
 * Why this module exists: the Fact Registry may only promote a fact when its
 * evidence can be checked. A single validator interface (Git, content hash,
 * recorded tests, human confirmation, claim-bound artifacts, ...) is not enough
 * on its own — the caller needs one deterministic answer per *evidence ref*,
 * with unknowns and evidence refs no registered validator can check reported
 * explicitly instead of being silently skipped. Skipping is the dangerous
 * failure mode: a fact with one checked ref and three unchecked refs must never
 * look "100% covered".
 *
 * Design rules:
 *   - A validator is looked up per evidence ref. A validator that does not
 *     support a ref is never invoked for it, so a non-applicable validator
 *     cannot poison the ref with a spurious `unknown`.
 *   - Tests shell out, inspect files, and are allowed to be slow, so validation
 *     is async and every validator call is awaited independently.
 *   - `validate(fact, context)` never throws. A validator contract says it must
 *     not throw, but this registry still catches throws, non-object returns,
 *     bad statuses and duplicate results: validation failures must surface as
 *     data, never as an exception on the fact-promotion path.
 *   - Results are deterministic: evidence refs keep their input order and
 *     validators run in sorted id order. A caller may run the same validation
 *     twice (e.g. a CLI verify and the promotion gate) and compare output.
 *   - Every returned result is JSON-safe and detached from validator-owned
 *     objects, so it can be journaled, stored in a fact record, or compared
 *     without leaking live references.
 *
 * Coverage semantics (this is the load-bearing rule):
 *   A ref is `pass` only when at least one validator passed it **and** no
 *   validator reported `fail`/`unknown` for the same ref. One conflicting or
 *   unknown result downgrades the whole ref to `fail`/`unknown`. Overall
 *   coverage is 100% only when every ref passes; zero evidence refs is 0%
 *   (nothing was verified), never 100%.
 *
 * Scope: this module only validates evidence. It does not write facts, does not
 * inject memory, and never executes a command supplied in evidence. Evidence-ref
 * `validatorId` is treated as provenance metadata only (it does not pin which
 * validators run); the registry attribute-by-construction stamps results with
 * the registered validator id so a validator cannot claim another validator's
 * identity.
 */

/** The only statuses a ValidationResult may carry. */
export const VALIDATION_STATUSES = Object.freeze(['pass', 'fail', 'unknown'])

/** Every evidence type the facts model defines, in canonical order. */
export const EVIDENCE_TYPES = Object.freeze([
  'git-diff',
  'test-result',
  'source-code',
  'runtime-trace',
  'user-confirmation',
  'formal-proof',
  'config-value',
])

/**
 * Evidence types with no validator in the default registry.
 *
 * Empty since v0.36: `runtime-trace` and `formal-proof` now have claim-bound
 * artifact validators (`lib/validators/artifact.js`), so every evidence type the
 * facts model defines has a default handler. The constant is kept exported for
 * compatibility (callers may print "unimplemented evidence types"); a custom
 * registry that drops a validator still reports such refs through
 * `validateAll().unimplemented` with reason `no-validator`, which does not
 * depend on this list.
 */
export const UNIMPLEMENTED_EVIDENCE_TYPES = Object.freeze([])

/**
 * Default ceiling for a file evidence read (`context.maxFileBytes`). 5 MB is
 * large enough for normal source/config files and small enough that validation
 * cannot become an accidental memory or IO attack on the pre-step path.
 */
export const DEFAULT_MAX_FILE_BYTES = 5_000_000

const VALIDATOR_ID_RE = /^[a-z][a-z0-9-]{0,63}$/
const MAX_DETAIL_STRING_CHARS = 500
const MAX_DETAIL_DEPTH = 6
const MAX_ERROR_CHARS = 200

/**
 * Short, single-line, bounded description of an error for a result detail.
 * Validators must never throw; this keeps whatever they catch small enough to
 * journal. Exported because every validator module reports errors the same way.
 *
 * @param {unknown} error thrown value, message, or string
 * @returns {string} one-line reason, at most 200 characters
 */
export function shortError(error) {
  let message
  if (typeof error === 'string') message = error
  else if (error && typeof error === 'object' && typeof error.message === 'string') message = error.message
  else if (error === null || error === undefined) message = 'unknown error'
  else message = String(error)
  const line = message.split(/\r?\n/).find((candidate) => candidate.trim()) ?? message
  const trimmed = line.trim()
  if (!trimmed) return 'unknown error'
  return trimmed.length > MAX_ERROR_CHARS ? `${trimmed.slice(0, MAX_ERROR_CHARS)}…` : trimmed
}

/**
 * Copy a value into something `JSON.stringify` can always encode: finite
 * numbers, strings, booleans, null, arrays and plain objects. Dates become ISO
 * strings, non-finite numbers become null, bigints become strings, functions
 * and symbols are dropped, cycles become `"[circular]"`, nesting is capped, and
 * long strings are truncated. This is what makes a result safe to journal and
 * cheap to store in a fact record.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 * @returns {unknown} JSON-safe copy (`undefined` for values JSON cannot hold)
 */
export function toJsonSafe(value, depth = 0, seen = new WeakSet()) {
  if (value === null) return null
  const kind = typeof value
  if (kind === 'string') {
    return value.length > MAX_DETAIL_STRING_CHARS
      ? `${value.slice(0, MAX_DETAIL_STRING_CHARS)}…`
      : value
  }
  if (kind === 'boolean') return value
  if (kind === 'number') return Number.isFinite(value) ? value : null
  if (kind === 'bigint') return value.toString()
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return undefined
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? value.toISOString() : null
  }
  if (kind !== 'object') return String(value)
  if (depth >= MAX_DETAIL_DEPTH) return '[depth-limit]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const copy = toJsonSafe(item, depth + 1, seen)
        return copy === undefined ? null : copy
      })
    }
    const copy = {}
    for (const [key, item] of Object.entries(value)) {
      // `__proto__` and friends are never meaningful result data and are a
      // cheap prototype-pollution vector once the copy is spread elsewhere.
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      const child = toJsonSafe(item, depth + 1, seen)
      if (child !== undefined) copy[key] = child
    }
    return copy
  } finally {
    seen.delete(value)
  }
}

/** @returns {boolean} true for `{}`-style objects, excluding arrays/Dates. */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Convert a clock/context value into a stable ISO-8601 string.
 * Accepts Date, finite epoch milliseconds, or a parseable date string. The
 * original string is preserved when it parses (so a caller-supplied timestamp
 * is not reformatted into something different), which keeps result equality
 * checks stable.
 *
 * @param {unknown} value
 * @returns {string|null} ISO-ish timestamp, or null when unusable
 */
function normalizeTimestamp(value) {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    const date = new Date(value)
    return Number.isFinite(date.getTime()) ? date.toISOString() : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 64) return null
    return Number.isFinite(Date.parse(trimmed)) ? trimmed : null
  }
  return null
}

/**
 * Resolve the timestamp stamped on results that do not supply `checkedAt`.
 * Order: explicit `context.now`, then the registry clock, then wall clock.
 * The final wall-clock fallback only exists so the function is total; normal
 * callers pass `context.now` or a clock, which keeps tests deterministic.
 *
 * @param {object|undefined} context
 * @param {Function|{now?: Function}|undefined} clock
 * @returns {string} ISO timestamp
 */
function resolveNow(context, clock) {
  if (context && typeof context === 'object') {
    const fromContext = normalizeTimestamp(context.now)
    if (fromContext) return fromContext
  }
  let fromClock
  try {
    if (typeof clock === 'function') fromClock = clock()
    else if (clock && typeof clock.now === 'function') fromClock = clock.now()
  } catch {
    fromClock = undefined
  }
  const normalized = normalizeTimestamp(fromClock)
  return normalized ?? new Date().toISOString()
}

/**
 * Read a fact's evidence refs defensively. A malformed fact (or a getter that
 * throws) must lead to "nothing verified", not to an exception.
 *
 * @param {unknown} fact
 * @returns {unknown[]} evidence refs array (possibly empty)
 */
function evidenceRefsOf(fact) {
  try {
    if (!isPlainObject(fact)) return []
    const refs = fact.evidenceRefs
    return Array.isArray(refs) ? refs : []
  } catch {
    return []
  }
}

/**
 * Build the one-ref fact view handed to a validator. `supports(fact)` and
 * `validate(fact, context)` are documented against a whole Fact, so callers may
 * keep using the fact's other fields; only the evidence scope is narrowed.
 *
 * @param {unknown} fact
 * @param {unknown} ref
 * @returns {object} shallow fact copy whose `evidenceRefs` is exactly `[ref]`
 */
function scopedFact(fact, ref) {
  const base = isPlainObject(fact) ? fact : {}
  return { ...base, evidenceRefs: [ref] }
}

/**
 * Normalize one raw validator return value into a registry result.
 * The registry stamps `validatorId` (who was called) and `evidenceType` (which
 * ref was checked) rather than trusting the validator for them. Invalid statuses
 * become `unknown` with an explanatory detail; a bad/missing `checkedAt` falls
 * back to the already-resolved validation timestamp.
 *
 * @param {unknown} raw
 * @param {{id: string}} validator
 * @param {string} nowIso
 * @param {number} evidenceIndex
 * @param {string|null} evidenceType
 * @returns {{status: string, validatorId: string, method: string, checkedAt: string,
 *   evidenceIndex: number, evidenceType: string|null, details?: unknown}}
 */
function normalizeResult(raw, validator, nowIso, evidenceIndex, evidenceType) {
  const object = isPlainObject(raw) ? raw : null
  let status = 'unknown'
  let problem = null
  if (!object) {
    problem = `validator returned ${raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw}, expected a ValidationResult object`
  } else if (VALIDATION_STATUSES.includes(raw.status)) {
    status = raw.status
  } else {
    problem = `invalid validation status: ${toJsonSafe(raw.status) ?? String(raw.status)}`
  }

  let method = validator.id
  if (object && typeof raw.method === 'string' && raw.method.trim()) {
    method = raw.method.trim().slice(0, 96)
  }

  let checkedAt = nowIso
  if (object) {
    const stamped = normalizeTimestamp(raw.checkedAt)
    if (stamped) checkedAt = stamped
  }

  let details
  if (problem) {
    details = { reason: problem }
  } else if (object && raw.details !== undefined) {
    details = toJsonSafe(raw.details)
    // A bare string detail is legal JSON but hard for callers to interpret, so
    // it is wrapped into the conventional `{reason}` shape.
    if (typeof details === 'string') details = { reason: details }
  }

  return {
    status,
    validatorId: validator.id,
    method,
    checkedAt,
    evidenceIndex,
    evidenceType: typeof evidenceType === 'string' && evidenceType ? evidenceType : null,
    ...(details === undefined ? {} : { details }),
  }
}

/**
 * Deep-ish copy of a registry result for `byEvidence` (results[] and
 * byEvidence[].results must not share nested `details` objects with each other).
 *
 * @param {object} result
 * @returns {object} detached JSON-safe copy
 */
function cloneResult(result) {
  return {
    status: result.status,
    validatorId: result.validatorId,
    method: result.method,
    checkedAt: result.checkedAt,
    evidenceIndex: result.evidenceIndex,
    evidenceType: result.evidenceType,
    ...(result.details === undefined ? {} : { details: toJsonSafe(result.details) }),
  }
}

/**
 * Create a validator with the documented FactValidator shape.
 *
 * @param {object} definition
 * @param {string} definition.id stable kebab-case id (e.g. `git`)
 * @param {(fact: object) => boolean} definition.supports true when this
 *   validator can check at least one evidence ref of the given fact
 * @param {(fact: object, context: object) => Promise<object>|object} definition.validate
 *   resolves one ValidationResult; must never throw (the registry still guards)
 * @returns {{id: string, supports: Function, validate: Function}} frozen validator
 * @throws {TypeError} when the id/function shape is invalid (a programmer
 *   error at registration time, unlike a validation failure)
 */
export function createValidator({ id, supports, validate } = {}) {
  if (typeof id !== 'string' || !VALIDATOR_ID_RE.test(id)) {
    throw new TypeError(`invalid validator id: ${String(id)} (expected /^[a-z][a-z0-9-]{0,63}$/)`)
  }
  if (typeof supports !== 'function') throw new TypeError(`validator "${id}" is missing supports(fact)`)
  if (typeof validate !== 'function') throw new TypeError(`validator "${id}" is missing validate(fact, context)`)
  return Object.freeze({ id, supports, validate })
}

/**
 * Merge several per-ref outcomes produced by one validator into a single
 * ValidationResult (the contract's return type). Used by the built-in validators
 * when they are called directly with a multi-ref fact; the registry normally
 * scopes a fact to exactly one evidence ref, so the merge is the identity.
 *
 * Precedence is fail > unknown > pass: a single bad ref must not be hidden by
 * good ones.
 *
 * @param {Array<object>} results per-ref `{status, method, details}` values
 * @returns {{status: string, method: string, details?: object}} merged result
 */
export function combineValidationResults(results) {
  const list = Array.isArray(results)
    ? results.filter((result) => isPlainObject(result) && VALIDATION_STATUSES.includes(result.status))
    : []
  if (list.length === 0) {
    return { status: 'unknown', method: 'evidence', details: { reason: 'no validation result' } }
  }
  if (list.length === 1) {
    return {
      status: list[0].status,
      method: typeof list[0].method === 'string' ? list[0].method : 'evidence',
      ...(list[0].details === undefined ? {} : { details: list[0].details }),
    }
  }
  const failed = list.find((result) => result.status === 'fail')
  const unknown = list.find((result) => result.status === 'unknown')
  const decisive = failed ?? unknown ?? list[0]
  const details = {
    evidence: list.map((result, index) => ({
      index,
      status: result.status,
      method: typeof result.method === 'string' ? result.method : null,
      ...(result.details === undefined ? {} : { details: toJsonSafe(result.details) }),
    })),
  }
  if (failed) details.reason = 'at least one evidence ref failed'
  else if (unknown) details.reason = 'at least one evidence ref could not be verified'
  return {
    status: failed ? 'fail' : unknown ? 'unknown' : 'pass',
    method: typeof decisive.method === 'string' ? decisive.method : 'evidence',
    details,
  }
}

/**
 * @param {object} [definition]
 * @param {Array<object>} [definition.validators] validators to register
 * @param {Function|{now?: Function}} [definition.clock] used for `checkedAt`
 *   when neither the result nor `context.now` supplies one. Function returning
 *   a Date/epoch-ms/ISO string, or an object with `now()`.
 * @returns {{
 *   list: () => Array<object>,
 *   get: (id: string) => object|undefined,
 *   supports: (fact: object) => boolean,
 *   forFact: (fact: object) => Array<object>,
 *   validate: (fact: object, context?: object) => Promise<Array<object>>,
 *   validateAll: (fact: object, context?: object) => Promise<object>,
 * }}
 *
 * @throws {TypeError} for an invalid validator list, malformed validator, or
 *   duplicate id. Failing loudly at construction is deliberate: silently
 *   dropping a validator would turn "not implemented" into "verified".
 */
export function createValidatorRegistry({ validators = [], clock } = {}) {
  if (!Array.isArray(validators)) throw new TypeError('validators must be an array')

  const byId = new Map()
  for (const candidate of validators) {
    if (!candidate || typeof candidate !== 'object') {
      throw new TypeError('each validator must be an object with id/supports/validate')
    }
    const id = candidate.id
    if (typeof id !== 'string' || !VALIDATOR_ID_RE.test(id)) {
      throw new TypeError(`invalid validator id: ${String(id)}`)
    }
    if (typeof candidate.supports !== 'function' || typeof candidate.validate !== 'function') {
      throw new TypeError(`validator "${id}" must expose supports(fact) and validate(fact, context)`)
    }
    if (byId.has(id)) throw new TypeError(`duplicate validator id: ${id}`)
    byId.set(id, Object.freeze({ id, supports: candidate.supports, validate: candidate.validate }))
  }
  const sortedValidators = Object.freeze([...byId.values()].sort((left, right) => (
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  )))

  /** Call `supports` without letting a broken validator break discovery. */
  function safeSupports(validator, fact) {
    try {
      return validator.supports(fact) === true
    } catch {
      return false
    }
  }

  /**
   * Run every supporting validator over every evidence ref, in deterministic
   * order (ref input order, then validator id). Results are normalized,
   * JSON-safe, and deduped per (evidence index, validator id, method).
   */
  async function collectResults(fact, context, nowIso) {
    const refs = evidenceRefsOf(fact)
    if (refs.length === 0) return []
    const supporting = sortedValidators.filter((validator) => refs.some((ref) => (
      safeSupports(validator, scopedFact(fact, ref))
    )))
    const results = []
    const seen = new Set()
    for (let evidenceIndex = 0; evidenceIndex < refs.length; evidenceIndex += 1) {
      const ref = refs[evidenceIndex]
      // A structurally invalid ref cannot be checked by anyone; `validateAll`
      // reports it as unknown/unimplemented instead of inventing a result.
      if (!isPlainObject(ref)) continue
      const evidenceType = typeof ref.type === 'string' && ref.type ? ref.type : null
      const scoped = scopedFact(fact, ref)
      for (const validator of supporting) {
        if (!safeSupports(validator, scoped)) continue
        let raw
        try {
          raw = await validator.validate(scoped, context)
        } catch (error) {
          raw = { status: 'unknown', details: { reason: `validator threw: ${shortError(error)}` } }
        }
        const raws = Array.isArray(raw) ? raw : [raw]
        for (const item of raws) {
          const normalized = normalizeResult(item, validator, nowIso, evidenceIndex, evidenceType)
          const key = `${evidenceIndex}\u0000${normalized.validatorId}\u0000${normalized.method}`
          if (seen.has(key)) continue
          seen.add(key)
          results.push(normalized)
        }
      }
    }
    return results
  }

  /** @see createValidatorRegistry */
  function list() {
    return [...sortedValidators]
  }

  /** @see createValidatorRegistry */
  function get(id) {
    return typeof id === 'string' ? byId.get(id) : undefined
  }

  /** True when at least one registered validator can check at least one ref. */
  function supports(fact) {
    const refs = evidenceRefsOf(fact)
    if (refs.length === 0) return false
    return sortedValidators.some((validator) => refs.some((ref) => (
      safeSupports(validator, scopedFact(fact, ref))
    )))
  }

  /** Registered validators that support at least one evidence ref, sorted by id. */
  function forFact(fact) {
    const refs = evidenceRefsOf(fact)
    if (refs.length === 0) return []
    return sortedValidators.filter((validator) => refs.some((ref) => (
      safeSupports(validator, scopedFact(fact, ref))
    )))
  }

  /**
   * Validate every evidence ref of `fact`; returns the flat result list.
   * Each result additionally carries `evidenceIndex` and `evidenceType`.
   * Never throws: a broken validator/fact yields `unknown` results.
   */
  async function validate(fact, context) {
    try {
      const nowIso = resolveNow(context, clock)
      return await collectResults(fact, context, nowIso)
    } catch (error) {
      // Only reachable through exotic fact proxies; report it as data.
      return [{
        status: 'unknown',
        validatorId: 'registry',
        method: 'validate',
        checkedAt: resolveNow(context, clock),
        evidenceIndex: 0,
        evidenceType: null,
        details: { reason: `registry failed: ${shortError(error)}` },
      }]
    }
  }

  /**
   * Validate every evidence ref and aggregate per-ref coverage.
   *
   * Returned shape:
   * ```
   * {
   *   results: ValidationResult[],            // flat, in deterministic order
   *   byEvidence: [{ index, type, uri, status, validatorId, method, results }],
   *   coverage: {
   *     // Counts are per evidence ref, not per result: a ref with one pass and
   *     // one unknown result counts once as unknown, never as passed.
   *     total, passed, failed, unknown, percent,
   *     // `details` is additive: the decisive result's JSON-safe details, so a
   *     // promotion policy can report a specific reason without re-reading `results`.
   *     evidenceRefs: [{ index, type, status, validatorId, method, details? }],
   *   },
   *   allPassed, anyFailed,
   *   unknowns:  [{ index, type, validatorId, method, reason }],
   *   unimplemented: [{ index, type, reason }],
   *   checkedAt,
   * }
   * ```
   * `allPassed` requires `total > 0`: an empty evidence list verified nothing
   * and must not read as success. `unimplemented.reason` is `not-implemented`
   * for a type in UNIMPLEMENTED_EVIDENCE_TYPES (empty in the default set since
   * v0.36) and `no-validator` for refs no registered validator can check (e.g. a
   * `git-diff` ref without a commitSha, or a validator set that omits a type).
   */
  async function validateAll(fact, context) {
    const nowIso = resolveNow(context, clock)
    const refs = evidenceRefsOf(fact)
    let results
    try {
      results = await collectResults(fact, context, nowIso)
    } catch (error) {
      results = []
      const fallback = {
        status: 'unknown',
        validatorId: 'registry',
        method: 'validate',
        checkedAt: nowIso,
        evidenceIndex: 0,
        evidenceType: null,
        details: { reason: `registry failed: ${shortError(error)}` },
      }
      if (refs.length > 0) results.push(fallback)
    }

    const resultsByIndex = new Map()
    for (const result of results) {
      const bucket = resultsByIndex.get(result.evidenceIndex) ?? []
      bucket.push(result)
      resultsByIndex.set(result.evidenceIndex, bucket)
    }

    const evidenceRefs = []
    const byEvidence = []
    const unknowns = []
    const unimplemented = []
    let passed = 0
    let failed = 0
    let unknown = 0

    for (let index = 0; index < refs.length; index += 1) {
      const ref = refs[index]
      const refIsObject = isPlainObject(ref)
      const type = refIsObject && typeof ref.type === 'string' && ref.type ? ref.type : null
      const uri = refIsObject && typeof ref.uri === 'string' ? ref.uri : null
      const refResults = resultsByIndex.get(index) ?? []
      const failResult = refResults.find((result) => result.status === 'fail')
      const unknownResult = refResults.find((result) => result.status === 'unknown')
      const passResult = refResults.find((result) => result.status === 'pass')

      let status = 'unknown'
      let decisive = null
      if (failResult) {
        status = 'fail'
        decisive = failResult
        failed += 1
      } else if (unknownResult) {
        status = 'unknown'
        decisive = unknownResult
        unknown += 1
      } else if (passResult) {
        status = 'pass'
        decisive = passResult
        passed += 1
      } else {
        // Nothing ran for this ref. Distinguish an honest implementation gap
        // from a type nobody registered so a caller can tell the difference.
        unknown += 1
        let reason
        if (!refIsObject || !type) reason = 'invalid-evidence-ref'
        else if (UNIMPLEMENTED_EVIDENCE_TYPES.includes(type)) reason = 'not-implemented'
        else reason = 'no-validator'
        unimplemented.push({ index, type, reason })
        unknowns.push({ index, type, validatorId: null, method: null, reason })
      }

      if (status === 'unknown' && decisive) {
        const detail = isPlainObject(decisive.details) && typeof decisive.details.reason === 'string'
          ? decisive.details.reason
          : decisive.method
        unknowns.push({ index, type, validatorId: decisive.validatorId, method: decisive.method, reason: detail })
      }

      const entry = {
        index,
        type,
        status,
        validatorId: decisive ? decisive.validatorId : null,
        method: decisive ? decisive.method : null,
        ...(decisive && decisive.details !== undefined ? { details: toJsonSafe(decisive.details) } : {}),
      }
      evidenceRefs.push(entry)
      byEvidence.push({
        index,
        type,
        uri,
        status,
        validatorId: entry.validatorId,
        method: entry.method,
        results: refResults.map(cloneResult),
      })
    }

    const total = refs.length
    return {
      results,
      byEvidence,
      coverage: {
        total,
        passed,
        failed,
        unknown,
        percent: total > 0 ? Math.round((passed / total) * 100) : 0,
        evidenceRefs,
      },
      allPassed: total > 0 && passed === total,
      anyFailed: failed > 0,
      unknowns,
      unimplemented,
      checkedAt: nowIso,
    }
  }

  return { list, get, supports, forFact, validate, validateAll }
}

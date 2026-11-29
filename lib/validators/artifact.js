/**
 * Claim-bound artifact validators: runtime traces and formal proofs.
 *
 * Why this module exists: `lib/facts/promotion.js` already requires
 * `runtime-trace` evidence for `experience` facts and `formal-proof` evidence for
 * `decision` facts, but no validator implemented those evidence types, so every
 * such ref was reported `not-implemented` and could never promote a fact. This
 * module validates the two strict JSON envelopes the recorder writes into the
 * repository:
 *
 *   runtime-trace (`dsh-hindsight-tuner/runtime-trace@1`)
 *     { schema, claimHash, outcome: 'pass'|'fail', capturedAt: ISO-8601,
 *       headSha?: 40|64 hex, summary?: <=500 chars }
 *   formal-proof (`dsh-hindsight-tuner/formal-proof@1`)
 *     { schema, claimHash, result: 'pass'|'fail', checkedAt: ISO-8601,
 *       checker?: <=200 chars, summary?: <=500 chars }
 *
 * ── What a passing check proves (and what it does NOT) ──────────────────────
 * It proves the artifact file is inside the workspace, is byte-identical to the
 * content the evidence ref recorded (`contentHash`), parses as the documented
 * schema, is bound to *this* fact's claim (`claimHash === sha256(normalizeClaim(
 * fact.claim))`), and records a passing outcome/result.
 *
 * It does NOT prove that the trace came from actually running the program, that
 * the proof was machine-checked, or that the claim is semantically true. This
 * validator never executes anything: running a "runtime trace" bundle or
 * shelling out to a `checker` command would be arbitrary code execution supplied
 * by whoever can write a fact. `checker` and `summary` are metadata only; a
 * valid envelope is a self-asserted, claim-bound record. That is the same trust
 * level as `test-result` (recorded, never executed), and it is deliberately
 * stronger than a bare assertion only in two ways: the artifact bytes are pinned
 * by hash, and the envelope cannot be replayed for a different claim.
 *
 * ── Evidence ref contract ──────────────────────────────────────────────────
 * `{type: 'runtime-trace'|'formal-proof', uri: <repo-relative path>,
 * contentHash: <sha256 of the exact artifact bytes>}`. Both fields are required
 * to pass. `commitSha` is NOT supported for artifacts: they are workspace files,
 * and a commit-pinned artifact would bypass the workspace containment and
 * at-rest hash checks. Such a ref is reported `unknown` with an explicit reason
 * rather than silently ignoring the pin.
 *
 * ── Status mapping ─────────────────────────────────────────────────────────
 *   pass    readable, contained, hash-matching, schema-valid envelope whose
 *           claim binding matches and whose recorded outcome/result is `pass`
 *   fail    stored hash mismatch; envelope claimHash mismatch; recorded
 *           outcome/result is `fail`; absolute/traversal/escaping path (invalid
 *           evidence ref, same policy as FileValidator)
 *   unknown missing hash; missing/unreadable/non-regular/oversized file; invalid
 *           UTF-8/JSON; wrong schema; unknown keys; bad field types/timestamps;
 *           missing cwd; unsupported `commitSha` pin. "I could not verify the
 *           artifact" is never evidence for the claim.
 *
 * All I/O is bounded and read-only: no writes, no network, no child processes.
 * `context.readFile(path)` can inject the bytes (tests), and
 * `context.maxArtifactBytes` caps reads (default 256 KiB, hard-clamped to 5 MiB).
 */

import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

import { claimHash } from '../facts/model.js'
import { combineValidationResults, createValidator, shortError } from './registry.js'

/** Evidence types this module owns. */
export const ARTIFACT_EVIDENCE_TYPES = Object.freeze(['runtime-trace', 'formal-proof'])

/** Stable validator ids (also the evidence types they validate). */
export const RUNTIME_TRACE_VALIDATOR_ID = 'runtime-trace'
export const FORMAL_PROOF_VALIDATOR_ID = 'formal-proof'

/** Stable method labels recorded on every result from each validator. */
export const RUNTIME_TRACE_METHOD = 'recorded-runtime-trace'
export const FORMAL_PROOF_METHOD = 'recorded-formal-proof'

/** Envelope schema tags; a mismatch is malformed evidence (unknown). */
export const RUNTIME_TRACE_SCHEMA = 'dsh-hindsight-tuner/runtime-trace@1'
export const FORMAL_PROOF_SCHEMA = 'dsh-hindsight-tuner/formal-proof@1'

/** Default artifact read ceiling: 256 KiB is a large JSON trace/proof summary. */
export const DEFAULT_MAX_ARTIFACT_BYTES = 256 * 1024
/** Hard ceiling even when a caller asks for more; artifacts must stay bounded. */
export const HARD_MAX_ARTIFACT_BYTES = 5 * 1024 * 1024

/** Envelope text bounds from the artifact contract. */
export const MAX_ARTIFACT_SUMMARY_CHARS = 500
export const MAX_PROOF_CHECKER_CHARS = 200

const SHA256_RE = /^[0-9a-f]{64}$/i
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
// ISO-8601 date-time with a mandatory zone designator: a "capturedAt" without a
// timezone cannot be compared across machines and is treated as malformed.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const MAX_UNKNOWN_KEYS_REPORTED = 5
const MAX_DETAIL_CHARS = 240

/**
 * Envelope shape per evidence type. `optional` values are the expected kind of
 * each optional field, so one generic strict validator can serve both types.
 */
const ARTIFACT_SPECS = Object.freeze({
  'runtime-trace': Object.freeze({
    type: 'runtime-trace',
    validatorId: RUNTIME_TRACE_VALIDATOR_ID,
    method: RUNTIME_TRACE_METHOD,
    schema: RUNTIME_TRACE_SCHEMA,
    resultField: 'outcome',
    timestampField: 'capturedAt',
    optional: Object.freeze({ headSha: 'commit', summary: 'summary' }),
    failReason: 'recorded runtime trace outcome is fail',
  }),
  'formal-proof': Object.freeze({
    type: 'formal-proof',
    validatorId: FORMAL_PROOF_VALIDATOR_ID,
    method: FORMAL_PROOF_METHOD,
    schema: FORMAL_PROOF_SCHEMA,
    resultField: 'result',
    timestampField: 'checkedAt',
    optional: Object.freeze({ checker: 'checker', summary: 'summary' }),
    failReason: 'recorded formal proof result is fail',
  }),
})

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/** Bounded, one-line, claim/body-free detail text. */
function clip(text, limit = MAX_DETAIL_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/** Bounded, sanitised field name for a malformed-envelope reason. */
function sanitizeFieldName(name) {
  return String(name).replace(/[^\w.:-]/g, '?').slice(0, 40)
}

/** Count Unicode code points, matching the fact model's bound semantics. */
function codePointLength(text) {
  let count = 0
  for (const _ of text) count += 1
  return count
}

/**
 * Normalise a workspace-relative artifact path, rejecting absolute, traversal,
 * control-character and drive/UNC forms. Identical policy to FileValidator: an
 * evidence ref may only address a file inside the validation workspace.
 *
 * @param {unknown} uri
 * @returns {{path?: string, error?: string}}
 */
function normalizeArtifactPath(uri) {
  if (typeof uri !== 'string' || uri.trim() === '') {
    return { error: 'artifact evidence needs a non-empty repo-relative uri' }
  }
  const raw = uri.trim()
  if (CONTROL_CHARS_RE.test(raw)) return { error: 'artifact path contains control characters' }
  const unified = raw.replace(/\\/g, '/')
  if (isAbsolute(raw) || unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    return { error: 'absolute paths are not allowed in artifact evidence refs' }
  }
  const segments = []
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return { error: 'path traversal ("..") is not allowed in artifact evidence refs' }
    segments.push(segment)
  }
  if (segments.length === 0) return { error: 'artifact path is empty after normalisation' }
  return { path: segments.join('/') }
}

function realpathOrNull(target) {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

/**
 * Apply `context.maxArtifactBytes`: default 256 KiB, hard-clamped to 5 MiB so a
 * caller cannot turn evidence validation into an unbounded allocation.
 */
function maxArtifactBytesOf(context) {
  const raw = Number(context?.maxArtifactBytes)
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_ARTIFACT_BYTES
  return Math.min(Math.trunc(raw), HARD_MAX_ARTIFACT_BYTES)
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Read artifact bytes through `context.readFile` (sync or async) when supplied,
 * otherwise directly from disk. The injected path is the already-contained real
 * path, so a fake reader cannot be pointed outside the workspace.
 *
 * @returns {Promise<Buffer>}
 */
async function readArtifactBytes(targetReal, context) {
  if (typeof context?.readFile === 'function') {
    const content = await context.readFile(targetReal)
    if (content === undefined || content === null) throw new Error('readFile returned no content')
    if (Buffer.isBuffer(content)) return content
    if (content instanceof Uint8Array) return Buffer.from(content)
    return Buffer.from(String(content), 'utf8')
  }
  return readFileSync(targetReal)
}

/**
 * Strictly validate one artifact envelope against its type spec.
 *
 * Every failure is malformed evidence -> `unknown` (caller maps it); the reason
 * names fields and expected values only, never artifact values, so a summary or
 * claim body cannot leak into a journaled result.
 *
 * @returns {{ok: true, envelope: object}|{ok: false, reason: string}}
 */
function validateEnvelope(spec, value) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'artifact envelope must be a JSON object' }
  }
  const allowed = new Set(['schema', 'claimHash', spec.resultField, spec.timestampField, ...Object.keys(spec.optional)])
  const unknownKeys = Object.keys(value).filter((key) => !allowed.has(key)).sort()
  if (unknownKeys.length > 0) {
    const listed = unknownKeys.slice(0, MAX_UNKNOWN_KEYS_REPORTED).map(sanitizeFieldName).join(', ')
    const suffix = unknownKeys.length > MAX_UNKNOWN_KEYS_REPORTED ? ', ...' : ''
    return { ok: false, reason: `artifact envelope has unsupported field(s): ${listed}${suffix}` }
  }
  if (value.schema !== spec.schema) {
    return { ok: false, reason: `artifact envelope schema must be "${spec.schema}"` }
  }
  if (typeof value.claimHash !== 'string' || !SHA256_RE.test(value.claimHash)) {
    return { ok: false, reason: 'artifact envelope claimHash must be 64 hex characters' }
  }
  const recorded = value[spec.resultField]
  if (recorded !== 'pass' && recorded !== 'fail') {
    return { ok: false, reason: `artifact envelope ${spec.resultField} must be "pass" or "fail"` }
  }
  const timestamp = value[spec.timestampField]
  if (typeof timestamp !== 'string' || !ISO_DATE_RE.test(timestamp) || !Number.isFinite(Date.parse(timestamp))) {
    return { ok: false, reason: `artifact envelope ${spec.timestampField} must be an ISO-8601 timestamp with a timezone` }
  }

  const envelope = {
    schema: spec.schema,
    claimHash: value.claimHash.toLowerCase(),
    [spec.resultField]: recorded,
    [spec.timestampField]: timestamp,
  }
  for (const [field, kind] of Object.entries(spec.optional)) {
    if (!hasOwn(value, field)) continue
    const fieldValue = value[field]
    if (kind === 'commit') {
      if (typeof fieldValue !== 'string' || !COMMIT_RE.test(fieldValue)) {
        return { ok: false, reason: `artifact envelope ${field} must be a 40 or 64 character hex Git commit sha` }
      }
      envelope[field] = fieldValue.toLowerCase()
    } else if (kind === 'checker') {
      if (typeof fieldValue !== 'string' || codePointLength(fieldValue) > MAX_PROOF_CHECKER_CHARS) {
        return { ok: false, reason: `artifact envelope checker must be a string of at most ${MAX_PROOF_CHECKER_CHARS} characters` }
      }
      envelope[field] = fieldValue
    } else {
      if (typeof fieldValue !== 'string' || codePointLength(fieldValue) > MAX_ARTIFACT_SUMMARY_CHARS) {
        return { ok: false, reason: `artifact envelope ${field} must be a string of at most ${MAX_ARTIFACT_SUMMARY_CHARS} characters` }
      }
      envelope[field] = fieldValue
    }
  }
  return { ok: true, envelope }
}

/**
 * Validate one artifact evidence ref end to end. Returns a status, never throws.
 *
 * @param {object} spec ARTIFACT_SPECS entry
 * @param {object} ref EvidenceRef
 * @param {object} context ValidationContext
 * @param {object} fact owning fact (for the claim binding)
 * @returns {Promise<{status: string, method: string, details?: object}>}
 */
async function validateArtifactRef(spec, ref, context, fact) {
  const pathInfo = normalizeArtifactPath(ref.uri)
  const rawUri = typeof ref.uri === 'string' ? clip(ref.uri, 120) : ''
  if (pathInfo.error) {
    return {
      status: 'fail',
      method: spec.method,
      details: { reason: pathInfo.error, uri: rawUri },
    }
  }
  const evidencePath = pathInfo.path
  const baseDetails = { type: spec.type, path: evidencePath }

  // A commit-pinned artifact is not a workspace artifact; ignoring the pin would
  // verify bytes that the evidence never claimed.
  const pinned = typeof ref.commitSha === 'string' ? ref.commitSha.trim() : ''
  if (pinned) {
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: `commitSha is not supported for ${spec.type} evidence; artifacts are workspace files pinned by contentHash` },
    }
  }

  const cwd = context && typeof context.cwd === 'string' && context.cwd ? context.cwd : null
  if (!cwd) {
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: 'no cwd in validation context; cannot resolve workspace artifacts' },
    }
  }

  const cwdResolved = resolve(cwd)
  const cwdReal = realpathOrNull(cwdResolved)
  if (!cwdReal) {
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: 'validation cwd is not accessible' },
    }
  }

  const target = resolve(cwdResolved, evidencePath)
  const lexicalRelative = relative(cwdResolved, target)
  if (lexicalRelative === '' || lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative)) {
    return { status: 'fail', method: spec.method, details: { ...baseDetails, reason: 'path escapes the workspace' } }
  }

  let targetReal
  try {
    targetReal = realpathSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { status: 'unknown', method: spec.method, details: { ...baseDetails, reason: 'artifact file not found' } }
    }
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: `artifact file not accessible: ${error?.code ?? 'unknown error'}` },
    }
  }

  const realRelative = relative(cwdReal, targetReal)
  if (realRelative === '' || realRelative.startsWith('..') || isAbsolute(realRelative)) {
    return { status: 'fail', method: spec.method, details: { ...baseDetails, reason: 'symlink escapes the workspace' } }
  }

  let stats
  try {
    stats = statSync(targetReal)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { status: 'unknown', method: spec.method, details: { ...baseDetails, reason: 'artifact file not found' } }
    }
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: `artifact file not accessible: ${error?.code ?? 'unknown error'}` },
    }
  }
  if (!stats.isFile()) {
    return { status: 'unknown', method: spec.method, details: { ...baseDetails, reason: 'artifact path is not a regular file' } }
  }

  const maxBytes = maxArtifactBytesOf(context)
  if (stats.size > maxBytes) {
    return {
      status: 'unknown',
      method: spec.method,
      details: {
        ...baseDetails,
        reason: `artifact exceeds maxArtifactBytes (${stats.size} > ${maxBytes})`,
        size: stats.size,
        maxArtifactBytes: maxBytes,
      },
    }
  }

  const rawHash = ref.contentHash
  if (rawHash === undefined || rawHash === null || rawHash === '') {
    return { status: 'unknown', method: spec.method, details: { ...baseDetails, reason: 'no stored hash' } }
  }
  if (typeof rawHash !== 'string' || !SHA256_RE.test(rawHash.trim())) {
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: 'invalid stored contentHash (expected 64 hex characters)' },
    }
  }
  const storedHash = rawHash.trim().toLowerCase()

  let bytes
  try {
    bytes = await readArtifactBytes(targetReal, context)
  } catch (error) {
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: `artifact could not be read: ${shortError(error)}` },
    }
  }
  if (bytes.length > maxBytes) {
    return {
      status: 'unknown',
      method: spec.method,
      details: {
        ...baseDetails,
        reason: `artifact exceeds maxArtifactBytes (${bytes.length} > ${maxBytes})`,
        size: bytes.length,
        maxArtifactBytes: maxBytes,
      },
    }
  }

  // At-rest integrity comes before parsing: a hash mismatch means the file is not
  // the artifact the evidence recorded, which is a contradiction, not a gap.
  const actualHash = sha256Bytes(bytes)
  if (actualHash !== storedHash) {
    return {
      status: 'fail',
      method: spec.method,
      details: { ...baseDetails, reason: 'content hash mismatch', expected: storedHash, actual: actualHash },
    }
  }

  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { status: 'unknown', method: spec.method, details: { ...baseDetails, reason: 'artifact is not valid UTF-8 text' } }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { status: 'unknown', method: spec.method, details: { ...baseDetails, reason: 'artifact is not valid JSON' } }
  }

  const envelopeResult = validateEnvelope(spec, parsed)
  if (!envelopeResult.ok) {
    return { status: 'unknown', method: spec.method, details: { ...baseDetails, reason: envelopeResult.reason } }
  }
  const envelope = envelopeResult.envelope

  // Claim binding: the artifact may only speak for the claim it was recorded
  // for. A different claimHash is a contradiction (the evidence belongs to
  // another fact), not a coverage gap.
  let expectedClaimHash
  try {
    expectedClaimHash = claimHash(fact?.claim)
  } catch {
    return {
      status: 'unknown',
      method: spec.method,
      details: { ...baseDetails, reason: 'fact claim is unavailable; cannot verify the artifact claim binding' },
    }
  }
  if (envelope.claimHash !== expectedClaimHash) {
    return {
      status: 'fail',
      method: spec.method,
      details: { ...baseDetails, reason: 'claimHash does not match the fact claim (artifact is bound to a different claim)' },
    }
  }

  if (envelope[spec.resultField] === 'fail') {
    return { status: 'fail', method: spec.method, details: { ...baseDetails, reason: spec.failReason } }
  }

  return {
    status: 'pass',
    method: spec.method,
    details: { ...baseDetails, size: stats.size, schema: spec.schema, claimBound: true },
  }
}

/**
 * Build one validator for an artifact evidence type.
 *
 * Supports refs with the matching type and a non-empty uri (so an unsupported
 * `commitSha` pin or a missing hash produces a specific `unknown` instead of
 * disappearing as "no validator"). Never throws: I/O and envelope failures are
 * results.
 */
function createArtifactValidator(spec) {
  const supportsRef = (ref) => Boolean(ref) && typeof ref === 'object'
    && ref.type === spec.type
    && typeof ref.uri === 'string'
    && ref.uri.trim() !== ''

  return createValidator({
    id: spec.validatorId,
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
            method: spec.method,
            details: { reason: `no ${spec.type} evidence ref with a repo-relative uri` },
          }
        }
        const results = []
        for (const ref of supported) {
          results.push(await validateArtifactRef(spec, ref, context || {}, fact || {}))
        }
        return combineValidationResults(results)
      } catch (error) {
        // Defensive only: every expected failure above is data. A validator
        // crash must still become a result, never an exception on the
        // pre-promotion path.
        return {
          status: 'unknown',
          method: spec.method,
          details: { reason: `${spec.type} validator failed: ${shortError(error)}` },
        }
      }
    },
  })
}

/**
 * Create the runtime-trace artifact validator.
 * @returns {{id: string, supports: Function, validate: Function}}
 */
export function createRuntimeTraceValidator() {
  return createArtifactValidator(ARTIFACT_SPECS['runtime-trace'])
}

/**
 * Create the formal-proof artifact validator.
 * @returns {{id: string, supports: Function, validate: Function}}
 */
export function createFormalProofValidator() {
  return createArtifactValidator(ARTIFACT_SPECS['formal-proof'])
}

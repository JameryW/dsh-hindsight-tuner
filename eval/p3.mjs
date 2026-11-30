#!/usr/bin/env node
/**
 * P3 oracle-fact protocol harness (v0.32; raw A5 baseline since v0.34, offline).
 *
 * ── What this is for ────────────────────────────────────────────────────────
 * The P3 experiment (A4 oracle-promoted facts vs A5 raw session facts) needs a
 * reproducible way to build the A4 oracle set *before* anyone starts a bank
 * experiment. Doing that by hand through the registry tool is error-prone: the
 * same claim can be re-typed with different whitespace, evidence can be added
 * without checking it, and the seed step can accidentally publish unverified or
 * multi-project facts. This module turns that setup into one deterministic,
 * offline protocol:
 *
 *   oracle facts JSON  ->  load + strict schema check
 *                      ->  verified mode (default, A4):
 *                            add/promote each fact in an ISOLATED temp registry
 *                            -> counts + claim-free results
 *                            -> optional, explicit, verified-only seed
 *                          raw mode (--mode raw, A5 synthetic baseline):
 *                            render one plain markdown doc per fact (same
 *                            claims, NO anchors/verification) -> optional seed
 *                      ->  claim-free JSON/text report
 *
 * Raw mode exists so the A5 control bank can be rebuilt from the same oracle
 * file: the same claims as A4, delivered as ordinary memory without provenance
 * anchors. That isolates the anchor/verification variable, but it is a
 * synthetic baseline, not a recording of real sessions — the P3 comparison
 * still needs real A4/A5 runs with frozen banks and the promotion gate.
 *
 * ── Honest limits (read before trusting a report) ───────────────────────────
 *   - The default validators are *reference checks*, not proof: a
 *     user-confirmation passes because a non-empty reference exists, and a
 *     test-result passes because it was recorded, never because it was run.
 *   - The temp registry is isolated from the user's registry on purpose: this
 *     harness verifies a file, it does not install facts into the live profile.
 *     Persisting them is still the explicit tool/command path.
 *   - Verifying and seeding facts proves only that artifacts exist and were
 *     published. It does NOT show that memory helps; P3 still needs real A4/A5
 *     runs with frozen banks and the promotion gate.
 *   - The report is deliberately claim-free: no claim text, evidence URI, token
 *     or validator detail ever enters it. It carries counts, fact ids, status
 *     codes, project ids and seed results only.
 *
 * ── Safety rails ────────────────────────────────────────────────────────────
 *   - A seed only runs when `--seed-bank`/`seedBank` is given; without it this
 *     module performs no HTTP, period.
 *   - The seed target must be loopback (`127.0.0.1`/`localhost`/`::1`), default
 *     `http://127.0.0.1:9077`; a remote URL is refused.
 *   - Only `verified` facts are seedable (the seed bridge's default status
 *     filter). Unverified/quarantined/duplicate facts stay in the counts.
 *   - An oracle set spanning more than one `scope.projectId` refuses to seed
 *     unless `allowMultipleProjects: true` is passed explicitly; the fact
 *     registry is shared per DSH_HOME, so silently mixing projects would publish
 *     one project's claims into another project's bank.
 *   - A real seed is read back before it counts: the report only says
 *     `seed.ok:true` when every published document id is listable in the bank
 *     (bounded pages/attempts). That is existence, not content or embedding
 *     proof, and `--no-verify-seed` records an explicit unverified publish.
 *   - Raw mode publishes the oracle's claims without verification by design;
 *     its report caveat says `synthetic-raw-baseline` and its documents carry no
 *     `[[fact:` anchor and no verification claim, so A5 cannot be mistaken for
 *     A4 evidence.
 *   - Every temporary fact directory is removed on the way out; the only files
 *     this module can leave behind are the `--out` report the caller asked for.
 *
 * Zero-dependency ESM; the module is pure apart from reading the oracle file,
 * writing the requested report, the isolated temp fact store (verified mode) and
 * the injected/default retain call for an explicit seed.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EVIDENCE_TYPES,
  FACT_TYPES,
  FactConflictError,
  FactError,
  FactLimitError,
  FactValidationError,
  MAX_CLAIM_CHARS,
  MAX_EVIDENCE_REFS,
  MAX_FACTS,
  MAX_STORE_BYTES,
  createFactRegistry,
  createFileFactStore,
  factIdFor,
  normalizeClaim,
  seedVerifiedFacts,
  MAX_SEED_DOC_BYTES,
} from '../lib/facts/index.js'
import { createDefaultValidatorRegistry } from '../lib/validators/index.js'
import { resolveGitHeadFs } from '../lib/git-fs.js'
import { listDocuments, retainMemories } from '../lib/http-client.js'
import { verifySeededDocuments } from './seed-verify.mjs'

/** Schema tag of the oracle facts file. */
export const P3_ORACLE_SCHEMA = 'dsh-hindsight-tuner/p3-oracle-facts@1'

/** Schema tag of the generated report. */
export const P3_REPORT_SCHEMA = 'dsh-hindsight-tuner/p3-report@1'

/** Oracle fact budget (same ceiling as the fact registry). */
export const MAX_ORACLE_FACTS = MAX_FACTS

/** Evidence refs per oracle fact (same ceiling as a fact record). */
export const MAX_ORACLE_EVIDENCE_REFS = MAX_EVIDENCE_REFS

/** Oracle file size ceiling (same ceiling as a fact registry file: 2 MiB). */
export const MAX_ORACLE_FILE_BYTES = MAX_STORE_BYTES

/** Extra seed tags identifying an eval-harness A4 oracle seed. */
export const P3_SEED_TAGS = Object.freeze(['source:fact', 'p3-oracle', 'harness:eval'])

/** Protocol modes: verified A4 (default) or raw A5 synthetic baseline. */
export const P3_MODES = Object.freeze(['verified', 'raw'])

/**
 * Caveats for a verified-mode report. `verified-only` records the seed policy
 * (only registry-verified facts are published).
 */
export const P3_CAVEATS = Object.freeze(['verified-only', 'observational-p3-still-required'])

/**
 * Caveats for a raw-mode (A5 synthetic baseline) report.
 *
 * `synthetic-raw-baseline` says the documents are *derived from the same oracle
 * file* without verification or provenance anchors, so this is a controlled
 * synthetic baseline, not real captured session batches. `verified-only` is
 * deliberately absent: raw mode publishes unverified claims by construction.
 */
export const P3_RAW_CAVEATS = Object.freeze(['synthetic-raw-baseline', 'observational-p3-still-required'])

/** Extra seed tags identifying an eval-harness raw A5 baseline seed. */
export const P3_RAW_SEED_TAGS = Object.freeze(['source:raw-facts', 'p3-a5', 'harness:eval'])

/** Envelope comment of a raw A5 baseline document (never a fact-seed envelope). */
export const RAW_DOCUMENT_SCHEMA = 'dsh-hindsight-tuner/p3-raw-document@1'

/** Prefix of a raw baseline document id (`rawdoc-` + the derived fact id). */
export const RAW_DOCUMENT_ID_PREFIX = 'rawdoc-'

/** Per-document byte ceiling for a raw baseline document (same order as a seed doc). */
export const MAX_RAW_DOC_BYTES = MAX_SEED_DOC_BYTES

/** Default loopback Hindsight endpoint for an explicit seed. */
export const DEFAULT_API_URL = 'http://127.0.0.1:9077'

const ORACLE_TOP_KEYS = Object.freeze(['schema', 'facts'])
const ORACLE_FACT_KEYS = Object.freeze(['type', 'claim', 'scope', 'evidenceRefs'])
const ORACLE_SCOPE_KEYS = Object.freeze(['projectId', 'branch', 'taskId', 'tenantId'])
const ORACLE_REF_KEYS = Object.freeze(['type', 'uri', 'contentHash', 'commitSha', 'result'])
const EVIDENCE_RESULTS = Object.freeze(['pass', 'fail', 'unknown'])
const SHA256_RE = /^[0-9a-f]{64}$/i
const COMMIT_RE = /^[0-9a-f]{7,64}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const MAX_REPORTED_ERRORS = 50
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1', '[::1]'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function normalizeNow(now) {
  if (now === undefined || now === null) return Date.now()
  if (now instanceof Date) {
    if (!Number.isFinite(now.getTime())) throw new TypeError('now must be a valid Date')
    return now.getTime()
  }
  if (typeof now === 'number') {
    if (!Number.isFinite(now)) throw new TypeError('now must be a finite epoch-milliseconds number')
    return now
  }
  if (typeof now === 'string' && Number.isFinite(Date.parse(now))) return Date.parse(now)
  throw new TypeError('now must be a Date, epoch milliseconds, or an ISO-8601 timestamp')
}

function nowIso(now) {
  return new Date(normalizeNow(now)).toISOString()
}

/** Normalize the mode option; an unknown mode is a programming/CLI error. */
function normalizeMode(mode) {
  if (mode === undefined || mode === null || mode === '') return 'verified'
  if (typeof mode !== 'string' || !P3_MODES.includes(mode.trim())) {
    throw new TypeError(`mode must be one of: ${P3_MODES.join(', ')} (got ${JSON.stringify(mode)})`)
  }
  return mode.trim()
}

function rawByteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/**
 * Defang anchor-like text so a raw document can never contain `[[fact:`.
 *
 * Claims and evidence URIs are user-controlled. A raw A5 doc must not be
 * mistaken for a verified fact document by `extractFactIds()` (or by a reader
 * copying an anchor), so the opening token is split: `[[fact:` -> `[ [fact:`.
 * This mirrors the anchor defanging in `lib/facts/seed.js`.
 */
function defangAnchorText(text) {
  return String(text ?? '').replace(/\[\[fact:/gi, '[ [fact:')
}

/** One-line, bounded, anchor-defanged field for the raw markdown document. */
function safeRawInline(value, max) {
  if (typeof value !== 'string') return ''
  const text = defangAnchorText(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}…` : chars.join('')
}

/** Truncate rendered text to a UTF-8 byte budget without splitting a code point. */
function clipRawDocument(text, maxBytes) {
  if (rawByteLength(text) <= maxBytes) return text
  const marker = '\n[… raw baseline truncated to fit the document bound]\n'
  const chars = [...text]
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (rawByteLength(chars.slice(0, mid).join('') + marker) <= maxBytes) low = mid
    else high = mid - 1
  }
  return `${chars.slice(0, low).join('')}${marker}`
}

/** Scope metadata line for a raw document (all values defanged/bounded). */
function rawScopeLine(scope) {
  const source = isPlainObject(scope) ? scope : {}
  const parts = [`project=${safeRawInline(source.projectId ?? '(none)', 200)}`]
  for (const [field, label] of [['tenantId', 'tenant'], ['branch', 'branch'], ['taskId', 'task']]) {
    if (typeof source[field] === 'string' && source[field].trim() !== '') {
      parts.push(`${label}=${safeRawInline(source[field], 200)}`)
    }
  }
  return parts.join(' · ')
}

/**
 * Render one plain-markdown A5 raw baseline document from an oracle fact.
 *
 * Deliberately NOT a fact-seed document: no `[[fact:<id>]]` anchor, no
 * fact-seed envelope, no verification fields and no "this fact is verified"
 * wording. It is readable ordinary memory that carries the same claim so the
 * A5 control arm sees the same content class as A4 — without A4's provenance
 * anchors, which is exactly the variable P3 is about.
 *
 * Deterministic: the same fact always renders byte-identical text (no clock),
 * and every claim/URI/scope value is anchor-defanged before it is embedded.
 * The document is capped at MAX_RAW_DOC_BYTES.
 *
 * @param {{type: string, claim: string, scope: object, evidenceRefs: object[]}} fact
 *   normalized oracle fact (as returned by `loadOracleFacts`)
 * @returns {string}
 */
export function renderRawFactDocument(fact) {
  if (!isPlainObject(fact)) throw new TypeError('renderRawFactDocument requires a fact object')
  if (typeof fact.claim !== 'string') throw new TypeError('renderRawFactDocument requires a claim string')
  if (!isPlainObject(fact.scope) || typeof fact.scope.projectId !== 'string') {
    throw new TypeError('renderRawFactDocument requires scope.projectId')
  }
  const refs = Array.isArray(fact.evidenceRefs) ? fact.evidenceRefs : []
  const lines = [
    `<!-- ${RAW_DOCUMENT_SCHEMA} -->`,
    '# P3 A5 raw baseline',
    '',
    '> unverified raw baseline: synthetic control memory derived from the P3 oracle file.',
    '> It carries the claim but no registry verification, no provenance anchor and',
    '> no claim that any evidence was checked. It is not a captured session fact.',
    '',
    `- claim: ${safeRawInline(fact.claim, MAX_CLAIM_CHARS)}`,
    `- type: ${safeRawInline(fact.type, 64)}`,
    `- scope: ${rawScopeLine(fact.scope)}`,
    '',
    '## evidence metadata (recorded, never verified)',
  ]
  if (refs.length === 0) {
    lines.push('- (none recorded)')
  } else {
    for (const ref of refs) {
      if (!isPlainObject(ref)) continue
      const parts = [`- ${safeRawInline(ref.type, 64)}: ${safeRawInline(ref.uri, 500)}`]
      if (typeof ref.commitSha === 'string') parts.push(`commit=${safeRawInline(ref.commitSha, 64)}`)
      if (typeof ref.contentHash === 'string') parts.push(`sha256=${safeRawInline(ref.contentHash.slice(0, 16), 16)}…`)
      if (typeof ref.result === 'string') parts.push(`recorded-result=${safeRawInline(ref.result, 16)} (not re-run)`)
      lines.push(parts.join(' · '))
    }
  }
  return clipRawDocument(`${lines.join('\n')}\n`, MAX_RAW_DOC_BYTES)
}

/**
 * Build one raw baseline document per oracle fact, with deterministic ids.
 *
 * The id is `rawdoc-` + the registry's own `factIdFor()` identity, so the same
 * oracle always produces the same document ids (repeated runs upsert instead of
 * appending duplicates). `factIdFor` collision suffixes are allocated in oracle
 * order, keeping the mapping deterministic even for duplicate claims.
 *
 * @param {object[]} facts normalized oracle facts
 * @returns {Array<{factId: string, documentId: string, content: string, bytes: number}>}
 */
export function buildRawDocuments(facts) {
  if (!Array.isArray(facts)) throw new TypeError('buildRawDocuments requires an array of facts')
  const taken = new Set()
  const documents = []
  for (const fact of facts) {
    const factId = factIdFor({ type: fact.type, claim: fact.claim, scope: fact.scope }, { taken })
    taken.add(factId)
    const content = renderRawFactDocument(fact)
    documents.push({
      factId,
      documentId: `${RAW_DOCUMENT_ID_PREFIX}${factId}`,
      content,
      bytes: rawByteLength(content),
    })
  }
  return documents
}

function clipError(error, limit = 240) {
  const text = String(error?.message ?? error ?? 'unknown error').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** A loopback URL only: the oracle seed publishes facts into a local bank. */
function isLoopbackApiUrl(apiUrl) {
  if (typeof apiUrl !== 'string' || apiUrl.trim() === '') return false
  let parsed
  try {
    parsed = new URL(apiUrl.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return LOOPBACK_HOSTS.includes(parsed.hostname)
}

/** Strict "only these keys" check with one clear error per unknown key. */
function checkAllowedKeys(errors, label, value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${label} has unknown field "${key}" (allowed: ${allowed.join(', ')})`)
  }
}

function checkText(errors, label, value, { max }) {
  if (typeof value !== 'string') {
    errors.push(`${label} must be a string`)
    return null
  }
  if (value.trim() === '') {
    errors.push(`${label} must not be empty`)
    return null
  }
  if (CONTROL_CHARS_RE.test(value)) {
    errors.push(`${label} must not contain control characters`)
    return null
  }
  const trimmed = value.trim()
  if ([...trimmed].length > max) {
    errors.push(`${label} must be at most ${max} characters`)
    return null
  }
  return trimmed
}

/**
 * Load and structurally validate an oracle facts file.
 *
 * The oracle is a plain JSON document: `{schema, facts:[{type, claim, scope,
 * evidenceRefs}]}`. Validation here is intentionally strict about the *file
 * shape* — unknown keys, wrong scalar types, oversized lists, an unsupported
 * evidence type or a malformed hash are fatal with a path such as
 * `facts[2].evidenceRefs[0].contentHash`. Semantic registry rules (claim
 * canonicalisation, duplicate claims, promotion) are applied by
 * `verifyOracleFacts` so the counts stay meaningful.
 *
 * `invalid` facts are NOT produced here: a file that fails this load is
 * unusable, and that is a CLI exit-1 error rather than a per-fact count.
 *
 * @param {{path: string, maxBytes?: number}} options
 * @returns {{ok: boolean, schema: string|null, facts: object[], errors: string[],
 *   path: string, bytes: number}}
 */
export function loadOracleFacts({ path, maxBytes = MAX_ORACLE_FILE_BYTES } = {}) {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new TypeError('loadOracleFacts: path must be a non-empty string')
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('loadOracleFacts: maxBytes must be a positive safe integer')
  }
  const target = resolve(path.trim())
  const bytesCap = Math.min(maxBytes, MAX_ORACLE_FILE_BYTES)

  const errors = []
  const result = { ok: false, schema: null, facts: [], errors, path: target, bytes: 0 }
  const pushError = (message) => {
    if (errors.length < MAX_REPORTED_ERRORS) errors.push(message)
  }

  let text
  let bytes
  try {
    const stats = statSync(target)
    if (!stats.isFile()) {
      pushError(`oracle facts path is not a file: ${target}`)
      return result
    }
    bytes = stats.size
    if (bytes > bytesCap) {
      pushError(
        `oracle facts file is ${bytes} bytes; the limit is ${bytesCap} bytes ` +
          `(split the oracle set or remove evidence detail)`,
      )
      return result
    }
    text = readFileSync(target, 'utf8')
  } catch (error) {
    pushError(`oracle facts file is not readable: ${target} (${errorMessage(error)})`)
    return result
  }
  result.bytes = bytes

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    pushError(`oracle facts file is not valid JSON: ${errorMessage(error)}`)
    return result
  }
  if (!isPlainObject(parsed)) {
    pushError('oracle facts file must contain a JSON object')
    return result
  }
  checkAllowedKeys(errors, 'oracle facts', parsed, ORACLE_TOP_KEYS)
  if (parsed.schema !== P3_ORACLE_SCHEMA) {
    pushError(`oracle facts schema must be ${JSON.stringify(P3_ORACLE_SCHEMA)} (got ${JSON.stringify(parsed.schema ?? null)})`)
  }
  result.schema = typeof parsed.schema === 'string' ? parsed.schema : null
  if (!Array.isArray(parsed.facts)) {
    pushError('oracle facts must have a facts array')
    return result
  }
  if (parsed.facts.length > MAX_ORACLE_FACTS) {
    pushError(`oracle facts has ${parsed.facts.length} facts; at most ${MAX_ORACLE_FACTS} are allowed`)
    return result
  }

  const facts = []
  for (let index = 0; index < parsed.facts.length; index += 1) {
    const label = `facts[${index}]`
    const raw = parsed.facts[index]
    if (!isPlainObject(raw)) {
      pushError(`${label} must be an object`)
      continue
    }
    const before = errors.length
    checkAllowedKeys(errors, label, raw, ORACLE_FACT_KEYS)

    const type = raw.type
    if (typeof type !== 'string' || !FACT_TYPES.includes(type)) {
      pushError(`${label}.type must be one of: ${FACT_TYPES.join(', ')}`)
    }

    let claim = null
    if (typeof raw.claim !== 'string') {
      pushError(`${label}.claim must be a string`)
    } else {
      const normalized = normalizeClaim(raw.claim)
      if (normalized === '') pushError(`${label}.claim must not be empty`)
      else if ([...normalized].length > MAX_CLAIM_CHARS) {
        pushError(`${label}.claim must be at most ${MAX_CLAIM_CHARS} characters`)
      } else if (CONTROL_CHARS_RE.test(raw.claim)) {
        pushError(`${label}.claim must not contain control characters`)
      } else {
        claim = normalized
      }
    }

    let scope = null
    if (!isPlainObject(raw.scope)) {
      pushError(`${label}.scope must be an object with a projectId`)
    } else {
      checkAllowedKeys(errors, `${label}.scope`, raw.scope, ORACLE_SCOPE_KEYS)
      const projectId = checkText(errors, `${label}.scope.projectId`, raw.scope.projectId, { max: 200 })
      const normalized = {}
      if (projectId !== null) normalized.projectId = projectId
      for (const field of ['branch', 'taskId', 'tenantId']) {
        if (raw.scope[field] === undefined || raw.scope[field] === null) continue
        // Same bounds as model.validateScope (tenantId is the tighter one).
        const text = checkText(errors, `${label}.scope.${field}`, raw.scope[field], {
          max: field === 'tenantId' ? 200 : 256,
        })
        if (text !== null) normalized[field] = text
      }
      if (projectId !== null) scope = normalized
    }

    let evidenceRefs = null
    if (!Array.isArray(raw.evidenceRefs)) {
      pushError(`${label}.evidenceRefs must be an array`)
    } else if (raw.evidenceRefs.length > MAX_ORACLE_EVIDENCE_REFS) {
      pushError(`${label}.evidenceRefs must contain at most ${MAX_ORACLE_EVIDENCE_REFS} entries`)
    } else {
      const refs = []
      for (let refIndex = 0; refIndex < raw.evidenceRefs.length; refIndex += 1) {
        const refLabel = `${label}.evidenceRefs[${refIndex}]`
        const rawRef = raw.evidenceRefs[refIndex]
        if (!isPlainObject(rawRef)) {
          pushError(`${refLabel} must be an object`)
          continue
        }
        checkAllowedKeys(errors, refLabel, rawRef, ORACLE_REF_KEYS)
        const refType = rawRef.type
        if (typeof refType !== 'string' || !EVIDENCE_TYPES.includes(refType)) {
          pushError(`${refLabel}.type must be one of: ${EVIDENCE_TYPES.join(', ')}`)
        }
        const uri = checkText(errors, `${refLabel}.uri`, rawRef.uri, { max: 2000 })
        const normalizedRef = {}
        if (typeof refType === 'string' && EVIDENCE_TYPES.includes(refType)) normalizedRef.type = refType
        if (uri !== null) normalizedRef.uri = uri
        if (rawRef.contentHash !== undefined) {
          if (typeof rawRef.contentHash !== 'string' || !SHA256_RE.test(rawRef.contentHash)) {
            pushError(`${refLabel}.contentHash must be a 64-character hexadecimal sha256 digest`)
          } else {
            normalizedRef.contentHash = rawRef.contentHash.toLowerCase()
          }
        }
        if (rawRef.commitSha !== undefined) {
          if (typeof rawRef.commitSha !== 'string' || !COMMIT_RE.test(rawRef.commitSha)) {
            pushError(`${refLabel}.commitSha must be a 7-64 character hexadecimal Git commit sha`)
          } else {
            normalizedRef.commitSha = rawRef.commitSha.toLowerCase()
          }
        }
        if (rawRef.result !== undefined) {
          if (typeof rawRef.result !== 'string' || !EVIDENCE_RESULTS.includes(rawRef.result)) {
            pushError(`${refLabel}.result must be one of: ${EVIDENCE_RESULTS.join(', ')}`)
          } else {
            normalizedRef.result = rawRef.result
          }
        }
        if (normalizedRef.type && normalizedRef.uri) refs.push(normalizedRef)
      }
      if (refs.length === raw.evidenceRefs.length) evidenceRefs = refs
    }

    if (errors.length === before && type && claim !== null && scope !== null && evidenceRefs !== null) {
      facts.push({ type, claim, scope, evidenceRefs })
    }
  }

  if (errors.length > 0) {
    if (errors.length >= MAX_REPORTED_ERRORS) errors.push('... more schema errors were not shown')
    return result
  }
  return { ok: true, schema: result.schema, facts, errors: [], path: target, bytes }
}

/** Claim-free reason codes for a promotion decision (never raw validator detail). */
function promotionReasonCodes(decision) {
  if (decision.status === 'verified') return []
  const codes = []
  const coverage = decision.coverage ?? {}
  const failed = Number.isFinite(coverage.failed) ? coverage.failed : 0
  const unknown = Number.isFinite(coverage.unknown) ? coverage.unknown : 0
  const total = Number.isFinite(coverage.total) ? coverage.total : 0
  if (failed > 0) codes.push('evidence-failed')
  if (unknown > 0) codes.push('evidence-unknown')
  if (total === 0) codes.push('no-evidence')
  const text = Array.isArray(decision.reasons) ? decision.reasons.join(' ') : ''
  if (/hypothesis facts are never auto-promoted/.test(text)) codes.push('hypothesis-not-promoted')
  if (/requires passing evidence of type/.test(text)) codes.push('policy-not-met')
  if (codes.length === 0) codes.push(typeof decision.status === 'string' ? decision.status : 'unknown')
  return codes
}

/**
 * Add and promote every oracle fact in an isolated temporary fact registry.
 *
 * The registry lives under `factDir` (a fresh temp directory when omitted; the
 * caller owns cleanup then) so the user's real registry is never touched. Each
 * fact is added through the normal registry path and promoted with
 * `createDefaultValidatorRegistry()` and `{cwd: repo, headSha}` context, which
 * is what runs the same Git/file/human/test validators the plugin would use.
 *
 * Statuses per fact: `verified`, `unverified`, `quarantined`, `duplicate` (the
 * claim already exists in that scope — the existing fact id is reported) or
 * `invalid` (the registry rejected the record; e.g. a direct caller bypassed
 * `loadOracleFacts` schema bounds). `counts` partitions the input exactly:
 * total = verified + unverified + quarantined + invalid + duplicate.
 *
 * Results and reasons are claim-free: they name fact ids, statuses and reason
 * codes only. The function never writes a report; `runP3Protocol` does.
 *
 * @param {{facts: object[], repo?: string, factDir?: string, now?: number|Date|string}} options
 * @returns {Promise<{ok: boolean, counts: object, results: object[],
 *   projectIds: string[], dir: string, headSha: string, claimsFreeReport: true}>}
 */
export async function verifyOracleFacts({ facts, repo, factDir, now } = {}) {
  if (!Array.isArray(facts)) throw new TypeError('verifyOracleFacts: facts must be an array')
  const repoPath = resolve(typeof repo === 'string' && repo.trim() !== '' ? repo.trim() : process.cwd())
  let repoStats
  try {
    repoStats = statSync(repoPath)
  } catch (error) {
    throw new Error(`repo path is not readable: ${repoPath} (${errorMessage(error)})`)
  }
  if (!repoStats.isDirectory()) throw new Error(`repo path is not a directory: ${repoPath}`)
  const headSha = resolveGitHeadFs(repoPath)
  if (typeof headSha !== 'string' || !COMMIT_RE.test(headSha)) {
    throw new Error(`not a git repository with a resolvable HEAD: ${repoPath}; pass --repo <checkout>`)
  }

  const ownDir = !(typeof factDir === 'string' && factDir.trim() !== '')
  const registryDir = ownDir ? mkdtempSync(join(tmpdir(), 'dsh-p3-oracle-')) : resolve(factDir.trim())
  mkdirSync(registryDir, { recursive: true })
  const clock = normalizeNow(now)
  const store = createFileFactStore({ dir: registryDir, clock: () => clock })
  const registry = createFactRegistry({ store, clock: () => clock })
  const validators = createDefaultValidatorRegistry({ clock: () => clock })
  const context = { cwd: repoPath, headSha, now: clock }

  const results = []
  const projectIds = new Set()
  for (let index = 0; index < facts.length; index += 1) {
    const fact = facts[index]
    const rawProjectId = isPlainObject(fact) && isPlainObject(fact.scope) && typeof fact.scope.projectId === 'string'
      ? fact.scope.projectId.trim()
      : ''
    if (rawProjectId) projectIds.add(rawProjectId)

    // registry.add() normalizes/validates the raw input itself (passing the
    // output of normalizeFactInput back in would be double-normalizing and its
    // derived claimHash field is not an input field). Keep the fact shape here
    // limited to the oracle fields so a hand-built entry cannot smuggle state.
    const input = isPlainObject(fact)
      ? { type: fact.type, claim: fact.claim, scope: fact.scope, evidenceRefs: fact.evidenceRefs }
      : fact
    let record
    try {
      record = registry.add(input)
    } catch (error) {
      if (error instanceof FactConflictError && error.kind === 'duplicate') {
        results.push({
          index,
          factId: typeof error.factId === 'string' ? error.factId : null,
          status: 'duplicate',
          reasons: ['duplicate-claim-in-scope'],
        })
        continue
      }
      if (error instanceof FactValidationError) {
        results.push({ index, factId: null, status: 'invalid', reasons: ['invalid-fact-input'] })
        continue
      }
      if (error instanceof FactLimitError) {
        results.push({ index, factId: null, status: 'invalid', reasons: ['registry-limit'] })
        continue
      }
      if (error instanceof FactError) {
        results.push({ index, factId: null, status: 'invalid', reasons: ['registry-error'] })
        continue
      }
      throw error
    }

    let decision
    try {
      decision = await registry.promote(record.factId, { validators, context })
    } catch (error) {
      results.push({ index, factId: record.factId, status: 'invalid', reasons: ['promotion-failed'] })
      continue
    }
    results.push({
      index,
      factId: record.factId,
      status: decision.status,
      reasons: promotionReasonCodes(decision),
    })
  }

  const counts = { total: facts.length, verified: 0, unverified: 0, quarantined: 0, invalid: 0, duplicate: 0 }
  for (const result of results) {
    if (Object.prototype.hasOwnProperty.call(counts, result.status)) counts[result.status] += 1
  }

  return {
    ok: true,
    counts,
    results,
    projectIds: [...projectIds].sort(),
    dir: registryDir,
    headSha,
    claimsFreeReport: true,
  }
}

/** Write JSON with a helpful error instead of a raw ENOENT. */
function writeReportFile(outPath, report) {
  const target = resolve(outPath)
  try {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  } catch (error) {
    throw new Error(`could not write report ${target}: ${errorMessage(error)}`)
  }
  return target
}

/**
 * Default listers/verification wiring for the post-seed read-back.
 *
 * The injected `listDocuments` is the test seam (no HTTP); the default wrapper
 * calls the same Hindsight `/documents` listing the plugin uses, with the seed's
 * own apiUrl/apiToken/bankId and a bounded timeout. A read-back is read-only and
 * only ever inspects document ids.
 */
function defaultReadBackLister({ targetUrl, apiToken, bankId }) {
  return (page) => listDocuments({
    apiUrl: targetUrl,
    apiToken,
    bankId,
    limit: page.limit,
    offset: page.offset,
    timeoutMs: 10_000,
  })
}

/**
 * Attach the bounded post-seed read-back to a seed block.
 *
 * Runs only when the publish succeeded, this is not a dry run, verification was
 * not disabled, and the seed reported at least one document id. `seed.verify`
 * stays null for every skipped case; `seed.verified` is a boolean (false unless
 * the read-back found every document). When verification runs it decides
 * `seed.ok`: a publish that cannot be read back is not a verified seed.
 *
 * Failure messages deliberately distinguish the publish phase from the read-back
 * phase: the publish error is left untouched; a read-back failure gets its own
 * message naming found/checked counts. Both are claim-free.
 *
 * @param {object} options seed block plus publish/dry-run/listing wiring
 * @returns {Promise<void>}
 */
async function applySeedReadBack({
  seed,
  dryRunFlag,
  verifySeedEnabled,
  injectedListDocuments,
  targetUrl,
  apiToken,
  sleep,
}) {
  seed.verify = null
  seed.verified = false
  if (seed.ok !== true || dryRunFlag === true || verifySeedEnabled !== true) return
  if (!Array.isArray(seed.documentIds) || seed.documentIds.length === 0) return
  const list = typeof injectedListDocuments === 'function'
    ? injectedListDocuments
    : defaultReadBackLister({ targetUrl, apiToken, bankId: seed.bankId })
  const verify = await verifySeededDocuments({
    documentIds: seed.documentIds,
    listDocuments: list,
    bankId: seed.bankId,
    ...(typeof sleep === 'function' ? { sleep } : {}),
  })
  seed.verify = verify
  seed.verified = verify.ok === true
  if (verify.ok !== true) {
    seed.ok = false
    const firstError = verify.errors.length > 0 ? verify.errors[0] : 'no expected document was listed'
    seed.error =
      `seed published ${seed.count} document(s) to bank ${seed.bankId} but read-back verification failed ` +
      `(${verify.found}/${verify.checked} found; ${firstError}); do not treat this bank as seeded`
  }
}

/**
 * Build (and optionally publish) the A5 synthetic-raw-baseline report.
 *
 * Raw mode does not use a fact registry or validators at all: it renders the
 * oracle's claims as ordinary markdown (no anchors, no verification fields) and
 * can publish them as the A5 control bank. The seed policy intentionally matches
 * verified mode: opt-in via `seedBank`, loopback URL only, one `retain` batch
 * with `async: true`, a multi-project oracle refuses unless explicitly allowed,
 * dry run plans ids with zero HTTP, and failures are values in the report.
 *
 * The report is claim-free like the verified one: it names counts, document
 * ids, bytes and project ids, never claim text or evidence URIs. In raw mode
 * `facts` is null (nothing is verified) and the seedable document set is the
 * `raw` block.
 *
 * @param {object} options internal wiring (loaded oracle, seed/retain options, clock)
 * @returns {Promise<object>} a `p3-report@1` object with `mode: 'raw'`
 */
async function runRawProtocol({
  loaded,
  seedBank,
  apiUrl,
  apiToken,
  dryRun,
  retain,
  clock,
  allowMultipleProjects,
  injectedListDocuments,
  verifySeed = true,
  sleep,
}) {
  const documents = buildRawDocuments(loaded.facts)
  const projectIds = [...new Set(
    loaded.facts
      .map((fact) => (isPlainObject(fact) && isPlainObject(fact.scope) ? fact.scope.projectId : null))
      .filter((projectId) => typeof projectId === 'string' && projectId.trim() !== '')
      .map((projectId) => projectId.trim()),
  )].sort()
  const bytes = documents.reduce((total, document) => total + document.bytes, 0)
  const documentIds = documents.map((document) => document.documentId)
  const requested = typeof seedBank === 'string' && seedBank.trim() !== ''
  const dryRunFlag = dryRun === true
  const seed = {
    requested,
    dryRun: requested ? dryRunFlag : false,
    bankId: requested ? seedBank.trim() : null,
    ok: null,
    count: 0,
    documentIds: [],
    skipped: null,
    verify: null,
    verified: false,
    error: null,
  }
  let resolvedTargetUrl = null

  if (requested) {
    if (projectIds.length > 1 && allowMultipleProjects !== true) {
      seed.ok = false
      seed.error =
        `oracle facts span ${projectIds.length} project scopes ` +
        `(${projectIds.slice(0, 5).join(', ')}); pass --allow-multiple-projects to seed them into one bank`
    } else {
      const targetUrl = apiUrl === undefined || apiUrl === null || String(apiUrl).trim() === ''
        ? DEFAULT_API_URL
        : String(apiUrl).trim()
      resolvedTargetUrl = targetUrl
      if (!isLoopbackApiUrl(targetUrl)) {
        seed.ok = false
        seed.error = `apiUrl must be a loopback URL (127.0.0.1/localhost/[::1]); got ${safeUrlForMessage(targetUrl)}`
      } else if (documents.length === 0) {
        // An empty oracle has nothing to publish: a successful no-op, no HTTP.
        seed.ok = true
        seed.count = 0
      } else if (dryRunFlag) {
        seed.ok = true
        seed.count = documents.length
        seed.documentIds = documentIds
      } else {
        const retainImpl = typeof retain === 'function' ? retain : retainMemories
        seed.count = documents.length
        seed.documentIds = documentIds
        try {
          const result = await retainImpl({
            apiUrl: targetUrl,
            apiToken,
            bankId: seed.bankId,
            items: documents.map((document) => ({
              content: document.content,
              document_id: document.documentId,
            })),
            async: true,
            tags: [...P3_RAW_SEED_TAGS],
            timeoutMs: 10_000,
          })
          seed.ok = Boolean(result && result.ok === true)
          seed.error = seed.ok ? null : clipError(result?.error ?? 'retainMemories failed')
        } catch (error) {
          seed.ok = false
          seed.error = clipError(error)
        }
      }
    }
  }

  await applySeedReadBack({
    seed,
    dryRunFlag,
    verifySeedEnabled: verifySeed,
    injectedListDocuments,
    targetUrl: resolvedTargetUrl,
    apiToken,
    sleep,
  })
  const caveats = [...P3_RAW_CAVEATS]
  if (seed.verify !== null && seed.verify.ok !== true) caveats.push('seed-not-verified')

  return {
    schema: P3_REPORT_SCHEMA,
    generatedAt: nowIso(clock),
    mode: 'raw',
    // Raw mode does not consult or validate a repository: the oracle file is the
    // only input, and the baseline is synthetic rather than commit-pinned.
    repo: null,
    headSha: null,
    // Nothing is verified in raw mode; counts are deliberately null, not zero.
    facts: null,
    raw: { total: documents.length, documentIds, bytes },
    projectIds,
    seed,
    caveats,
  }
}

/**
 * Run the whole offline protocol: verify the oracle file, then optionally seed
 * the verified facts into one loopback bank, then build the claim-free report.
 *
 * The seed is opt-in (`seedBank`): without it there is no HTTP at all. With it,
 * only `verified` facts are published in verified mode (the seed bridge's
 * default status filter), the URL must be loopback, and a multi-project oracle
 * refuses unless `allowMultipleProjects` is explicitly true. Seed failures are
 * reported inside the report (`seed.ok:false`) and also make the CLI exit 1;
 * verification failures (bad file, non-repo) throw instead, because no report is
 * meaningful.
 *
 * `mode:'raw'` skips the registry entirely and builds the A5 synthetic
 * baseline: one plain markdown document per oracle fact (same claims, no
 * anchors, no verification) that can be published through the injected retain.
 * `repo`/`factDir` are unused in raw mode; the oracle file is still validated
 * with the same strict schema. Reports carry `mode` and (for raw) a `raw`
 * document/byte block; verified reports carry `raw: null`.
 *
 * @param {{factsPath: string, repo?: string, mode?: 'verified'|'raw',
 *   seedBank?: string|null, apiUrl?: string, apiToken?: string,
 *   dryRun?: boolean, outPath?: string, retain?: Function,
 *   now?: number|Date|string, factDir?: string,
 *   allowMultipleProjects?: boolean}} options
 * @returns {Promise<object>} the `p3-report@1` object
 */
export async function runP3Protocol({
  factsPath,
  repo,
  mode = 'verified',
  seedBank = null,
  apiUrl,
  apiToken,
  dryRun = false,
  outPath = null,
  retain,
  now,
  factDir,
  allowMultipleProjects = false,
  listDocuments: injectedListDocuments,
  verifySeed = true,
  sleep,
} = {}) {
  const selectedMode = normalizeMode(mode)
  const loaded = loadOracleFacts({ path: factsPath })
  if (!loaded.ok) {
    const error = new Error(`invalid oracle facts: ${loaded.errors.join('; ')}`)
    error.errors = loaded.errors
    throw error
  }
  const clock = normalizeNow(now)
  if (selectedMode === 'raw') {
    const report = await runRawProtocol({
      loaded,
      seedBank,
      apiUrl,
      apiToken,
      dryRun,
      retain,
      clock,
      allowMultipleProjects,
      injectedListDocuments,
      verifySeed,
      sleep,
    })
    if (typeof outPath === 'string' && outPath.trim() !== '') writeReportFile(outPath, report)
    return report
  }
  const repoPath = resolve(typeof repo === 'string' && repo.trim() !== '' ? repo.trim() : process.cwd())
  const ownsDir = !(typeof factDir === 'string' && factDir.trim() !== '')
  const workDir = ownsDir ? mkdtempSync(join(tmpdir(), 'dsh-p3-protocol-')) : resolve(factDir.trim())

  try {
    const verification = await verifyOracleFacts({ facts: loaded.facts, repo: repoPath, factDir: workDir, now: clock })
    const requested = typeof seedBank === 'string' && seedBank.trim() !== ''
    const dryRunFlag = dryRun === true
    const bankId = requested ? seedBank.trim() : null
    const seed = {
      requested,
      dryRun: requested ? dryRunFlag : false,
      bankId,
      ok: null,
      count: 0,
      documentIds: [],
      skipped: null,
      verify: null,
      verified: false,
      error: null,
    }
    let resolvedTargetUrl = null

    if (requested) {
      if (verification.projectIds.length > 1 && allowMultipleProjects !== true) {
        seed.ok = false
        seed.error =
          `oracle facts span ${verification.projectIds.length} project scopes ` +
          `(${verification.projectIds.slice(0, 5).join(', ')}); pass --allow-multiple-projects to seed them into one bank`
      } else {
        const targetUrl = apiUrl === undefined || apiUrl === null || String(apiUrl).trim() === ''
          ? DEFAULT_API_URL
          : String(apiUrl).trim()
        resolvedTargetUrl = targetUrl
        if (!isLoopbackApiUrl(targetUrl)) {
          seed.ok = false
          seed.error = `apiUrl must be a loopback URL (127.0.0.1/localhost/[::1]); got ${safeUrlForMessage(targetUrl)}`
        } else {
          let seedResult
          try {
            const store = createFileFactStore({ dir: verification.dir, clock: () => clock })
            const state = store.load()
            seedResult = await seedVerifiedFacts({
              apiUrl: targetUrl,
              apiToken,
              bankId,
              facts: state.facts,
              tags: [...P3_SEED_TAGS],
              dryRun: dryRunFlag,
              ...(typeof retain === 'function' ? { retain } : {}),
              now: clock,
            })
          } catch (error) {
            seedResult = { ok: false, count: 0, documentIds: [], skipped: null, error: clipError(error) }
          }
          seed.ok = seedResult.ok === true
          seed.count = Number.isSafeInteger(seedResult.count) ? seedResult.count : 0
          seed.documentIds = Array.isArray(seedResult.documentIds) ? [...seedResult.documentIds] : []
          seed.skipped = seedResult.skipped ?? null
          seed.error = seedResult.error ?? null
        }
      }
    }

    await applySeedReadBack({
      seed,
      dryRunFlag,
      verifySeedEnabled: verifySeed,
      injectedListDocuments,
      targetUrl: resolvedTargetUrl,
      apiToken,
      sleep,
    })
    const caveats = [...P3_CAVEATS]
    if (seed.verify !== null && seed.verify.ok !== true) caveats.push('seed-not-verified')

    const report = {
      schema: P3_REPORT_SCHEMA,
      generatedAt: nowIso(clock),
      mode: 'verified',
      repo: repoPath,
      headSha: verification.headSha,
      facts: { ...verification.counts },
      raw: null,
      projectIds: [...verification.projectIds],
      seed,
      caveats,
    }
    if (typeof outPath === 'string' && outPath.trim() !== '') writeReportFile(outPath, report)
    return report
  } finally {
    if (ownsDir) {
      try {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
      } catch {
        // Best-effort cleanup: a leaked temp dir is not a protocol failure.
      }
    }
  }
}

/** URL without credentials/query for a safe error message (never logs a token). */
function safeUrlForMessage(raw) {
  try {
    const parsed = new URL(raw)
    const host = parsed.hostname
    const port = parsed.port ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${host}${port}`
  } catch {
    return '<unparsable url>'
  }
}

/**
 * Claim-free human summary of a report. Names counts, repo/head, project ids,
 * seed result and caveats only — never a claim or evidence reference.
 *
 * @param {object} report p3-report@1 object
 * @returns {string}
 */
export function formatP3Report(report) {
  const facts = report.facts ?? {}
  const raw = report.raw ?? null
  const mode = report.mode === 'raw' ? 'raw' : 'verified'
  const lines = []
  if (mode === 'raw') {
    lines.push('p3 oracle protocol (claim-free; raw A5 synthetic baseline, no verification)')
    lines.push('  mode: raw · repo: not used (synthetic baseline, no commit pinning)')
    lines.push(`  raw: ${raw ? raw.total : 0} document(s) · ${raw ? raw.bytes : 0} bytes · ` +
      'no [[fact:]] anchors, no verification claims')
    lines.push('  facts: not verified (raw mode publishes oracle claims as ordinary memory)')
  } else {
    lines.push('p3 oracle protocol (claim-free; verifies references only)')
    lines.push(`  mode: verified · repo: ${report.repo} @ ${report.headSha}`)
    lines.push(
      `  facts: ${facts.total ?? 0} total · ${facts.verified ?? 0} verified · ` +
        `${facts.unverified ?? 0} unverified · ${facts.quarantined ?? 0} quarantined · ` +
        `${facts.invalid ?? 0} invalid · ${facts.duplicate ?? 0} duplicate`,
    )
  }
  lines.push(`  projects: ${report.projectIds.length > 0 ? report.projectIds.join(', ') : 'none'}`)
  const seed = report.seed ?? {}
  if (!seed.requested) {
    lines.push(
      mode === 'raw'
        ? '  seed: off (pass --seed-bank to publish the raw A5 baseline)'
        : '  seed: off (pass --seed-bank to publish verified facts)',
    )
  } else if (seed.ok !== true) {
    if (seed.verify !== null && seed.verify !== undefined && seed.verify.ok !== true) {
      const verify = seed.verify
      const missingCount = Array.isArray(verify.missing) ? verify.missing.length : 0
      const listingFailed = Array.isArray(verify.errors)
        && verify.errors.some((error) => /listing (failed|threw)/i.test(error))
      lines.push(
        `  seed: published ${seed.count} document(s) to bank ${seed.bankId} but read-back verification FAILED ` +
          `(found ${verify.found}/${verify.checked}, missing ${missingCount}${listingFailed ? ', listing error' : ''})`,
      )
      lines.push(`  seed error: ${seed.error ?? 'unknown error'}`)
    } else {
      lines.push(`  seed: failed · bank ${seed.bankId ?? '?'} · ${seed.error ?? 'unknown error'}`)
    }
  } else if (seed.dryRun) {
    const ids = Array.isArray(seed.documentIds) ? seed.documentIds : []
    lines.push(`  seed: dry run · bank ${seed.bankId} · would publish ${seed.count} document(s)` +
      `${ids.length > 0 ? ` · ${ids.slice(0, 8).join(', ')}${ids.length > 8 ? `, …+${ids.length - 8}` : ''}` : ''}`)
  } else if (seed.verify !== null && seed.verify !== undefined && seed.verify.ok === true) {
    lines.push(
      `  seed: published ${seed.count} document(s) to bank ${seed.bankId} · ` +
        `read-back verified ${seed.verify.found}/${seed.verify.checked}`,
    )
  } else {
    lines.push(`  seed: published ${seed.count} document(s) to bank ${seed.bankId} (read-back verification skipped)`)
  }
  lines.push(`  caveats: ${Array.isArray(report.caveats) ? report.caveats.join(', ') : ''}`)
  return lines.join('\n')
}

const USAGE = `Usage: node eval/p3.mjs --facts <oracle.json> [options]

Build a claim-free P3 setup report from one oracle facts file, offline. In the
default verified mode the facts are added/promoted in an isolated temp registry
(A4) and only verified facts can be seeded. In raw mode the same oracle is
rendered as ordinary markdown for the A5 synthetic baseline: same claims, no
verification and no [[fact:]] anchors, seeded only when explicitly asked.

Options:
  --facts <file>              oracle facts JSON (p3-oracle-facts@1) (required)
  --mode <verified|raw>       verified A4 (default) or raw A5 baseline
  --repo <path>               repository for verified-mode evidence validation
                              (default cwd; unused in raw mode)
  --out <file>                write the JSON report to this file
  --seed-bank <id>            explicitly seed into this bank (verified facts in
                              verified mode; raw baseline docs in raw mode)
  --api-url <url>             loopback Hindsight URL (default ${DEFAULT_API_URL})
  --api-token <token>         API token for the seed request (never logged)
  --dry-run                   plan the seed (zero HTTP) and report document ids
  --no-verify-seed            skip the post-seed read-back (default: verify every
                              published document id is listable in the bank)
  --allow-multiple-projects   allow one seed for an oracle spanning >1 projectId
  --help, -h                  show this help

Without --seed-bank there is no HTTP. A non-dry seed is read back from the bank
with a bounded listing (a few pages/attempts) before the report says the bank is
seeded. Exit 0 when a report is produced and, for a real seed, every published
document id was read back (unverified/quarantined facts are only warned about);
exit 1 for an invalid oracle, a non-repository --repo (verified mode), any seed
publish failure, or a read-back verification failure (missing documents stay
seed.ok:false with the seed-not-verified caveat).

Raw mode is a synthetic controlled baseline, not real captured sessions: the
documents carry the oracle claims without verification or provenance anchors.
The validators in verified mode are reference checks, not proof. Neither mode is
evidence that memory helps; P3 still needs real A4/A5 runs with frozen banks and
the promotion gate.

Examples:
  node eval/p3.mjs --facts p3-oracle.json --repo . --out p3-a4.json
  node eval/p3.mjs --facts p3-oracle.json --mode raw --seed-bank A5 --dry-run
`

const VALUE_FLAGS = new Map([
  ['--facts', 'facts'],
  ['--mode', 'mode'],
  ['--repo', 'repo'],
  ['--out', 'out'],
  ['--seed-bank', 'seedBank'],
  ['--api-url', 'apiUrl'],
  ['--api-token', 'apiToken'],
])

const BOOLEAN_FLAGS = new Map([
  ['--dry-run', 'dryRun'],
  ['--no-verify-seed', 'noVerifySeed'],
  ['--allow-multiple-projects', 'allowMultipleProjects'],
])

function parseArgs(argv) {
  const parsed = {
    help: false,
    facts: null,
    mode: null,
    repo: null,
    out: null,
    seedBank: null,
    apiUrl: null,
    apiToken: null,
    dryRun: false,
    noVerifySeed: false,
    allowMultipleProjects: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      parsed.help = true
      continue
    }
    const valueKey = VALUE_FLAGS.get(arg)
    if (valueKey) {
      if (parsed[valueKey] !== null) throw new Error(`${arg} was given more than once`)
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${arg} requires a value`)
      parsed[valueKey] = value
      index += 1
      continue
    }
    const booleanKey = BOOLEAN_FLAGS.get(arg)
    if (booleanKey) {
      if (parsed[booleanKey]) throw new Error(`${arg} was given more than once`)
      parsed[booleanKey] = true
      continue
    }
    if (arg.startsWith('-')) throw new Error(`unknown option ${JSON.stringify(arg)}`)
    throw new Error(`unexpected argument ${JSON.stringify(arg)}`)
  }
  if (!parsed.help) {
    if (!parsed.facts) throw new Error('--facts <oracle.json> is required')
    if (parsed.mode !== null) {
      const mode = parsed.mode.trim()
      if (!P3_MODES.includes(mode)) {
        throw new Error(`--mode must be one of: ${P3_MODES.join(', ')} (got ${JSON.stringify(parsed.mode)})`)
      }
      parsed.mode = mode
    }
    if ((parsed.apiUrl !== null || parsed.apiToken !== null) && !parsed.seedBank) {
      throw new Error('--api-url/--api-token require --seed-bank (no seed is requested)')
    }
    if (parsed.dryRun && !parsed.seedBank) {
      // Allowed: "--dry-run" then only documents that verification writes nothing
      // outside the temp registry. Kept permissive so a preregistered command line
      // still works before a bank is chosen.
    }
  }
  return parsed
}

/**
 * CLI entry point. Returns the process exit code (0 report produced, 1 failure)
 * and never throws; importing this module has no side effects.
 *
 * @param {string[]} [argv] defaults to process.argv.slice(2)
 * @param {{stdout?: Function, stderr?: Function}} [io] injectable streams for tests
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = typeof io.stdout === 'function' ? io.stdout : (text) => process.stdout.write(text)
  const stderr = typeof io.stderr === 'function' ? io.stderr : (text) => process.stderr.write(text)

  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    stderr(`p3: ${errorMessage(error)}\n`)
    stderr('Run `node eval/p3.mjs --help` for usage.\n')
    return 1
  }
  if (args.help) {
    stdout(`${USAGE}\n`)
    return 0
  }
  if ((args.mode ?? 'verified') === 'raw' && args.repo) {
    // Raw mode has no commit-pinned evidence to check, so the oracle file is the
    // only input. Say so instead of silently ignoring a --repo a user supplied.
    stderr('p3: warning: --repo is ignored in raw mode (the raw baseline is synthetic)\n')
  }

  let report
  try {
    report = await runP3Protocol({
      factsPath: args.facts,
      repo: args.repo ?? undefined,
      mode: args.mode ?? 'verified',
      seedBank: args.seedBank,
      apiUrl: args.apiUrl ?? undefined,
      apiToken: args.apiToken ?? undefined,
      dryRun: args.dryRun,
      outPath: args.out ?? null,
      allowMultipleProjects: args.allowMultipleProjects,
      verifySeed: !args.noVerifySeed,
    })
  } catch (error) {
    stderr(`p3: ${errorMessage(error)}\n`)
    return 1
  }

  stdout(`${formatP3Report(report)}\n`)
  if (args.noVerifySeed && report.seed && report.seed.requested && report.seed.dryRun !== true) {
    stderr(
      'p3: warning: --no-verify-seed: published documents were not read back; ' +
        'the bank is reported as seeded from the publish response alone\n',
    )
  }
  if (report.mode === 'raw') {
    // A raw A5 seed is synthetic and unverified by design; say so on stderr so a
    // transcript cannot mistake it for A4 setup or real session facts.
    stderr(
      'p3: warning: raw mode writes synthetic A5 baseline documents without verification ' +
        'or fact anchors; this is not real session data and must not be reported as A4 evidence\n',
    )
  }
  const facts = report.facts ?? {}
  const nonVerified =
    (facts.unverified ?? 0) + (facts.quarantined ?? 0) + (facts.invalid ?? 0) + (facts.duplicate ?? 0)
  if (nonVerified > 0) {
    stderr(
      `p3: warning: ${nonVerified} fact(s) are not verified and are not seedable ` +
        `(unverified ${facts.unverified ?? 0}, quarantined ${facts.quarantined ?? 0}, ` +
        `invalid ${facts.invalid ?? 0}, duplicate ${facts.duplicate ?? 0})\n`,
    )
  }
  if (report.seed && report.seed.requested && report.seed.ok !== true) {
    stderr(`p3: seed failed: ${report.seed.error ?? 'unknown error'}\n`)
    return 1
  }
  return 0
}

function canonicalPath(value) {
  try {
    return resolve(realpathSync.native(value))
  } catch {
    return resolve(value)
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  const self = canonicalPath(fileURLToPath(import.meta.url))
  const script = canonicalPath(process.argv[1])
  return process.platform === 'win32' ? self.toLowerCase() === script.toLowerCase() : self === script
}

// Importing the module (tests, another script) must have no side effects; only a
// direct `node eval/p3.mjs` invocation runs the CLI.
if (invokedDirectly()) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      process.stderr.write(`p3: ${errorMessage(error)}\n`)
      process.exitCode = 1
    })
}

#!/usr/bin/env node
/**
 * Claim-bound artifact recorder (v0.36.0).
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * The fact promotion policy already accepts two kinds of evidence that are
 * impossible to observe from the plugin itself: a runtime trace (`experience`
 * facts) and a formal-proof result (`decision` facts). The v0.36 validators
 * check a strict JSON envelope whose `claimHash` is derived from the fact claim
 * exactly the way the registry derives it (NFKC + collapsed whitespace + sha256).
 * Hand-writing that envelope is error-prone in two dangerous ways:
 *
 *   - a claim typed with different whitespace/Unicode has a different hash, so an
 *     honest artifact silently stops matching its fact; and
 *   - the artifact must contain no claim text and must be identified in the fact
 *     registry by repo-relative `uri` + sha256 `contentHash` of the exact bytes,
 *     which are easy to compute wrong.
 *
 * This script produces the envelope, the file and the registry-ready hashes in
 * one deterministic step:
 *
 *   node scripts/record-artifact.mjs \
 *     --type runtime-trace --claim "<same claim as the fact>" --result pass \
 *     --out artifacts/runtime-trace.json --summary "integration run" [--json]
 *
 * The output is strict JSON with sorted keys and one trailing newline. The
 * printed `contentHash` is the sha256 of the file bytes, so it can be pasted into
 * the fact's evidenceRef together with the repo-relative path. The script prints
 * hashes/counts only, never the claim text.
 *
 * ── What the evidence means (honest limit) ──────────────────────────────────
 * This is SELF-ASSERTED evidence: whoever runs the recorder can pass `--result
 * pass`. The validators can prove only that the artifact exists, is unchanged
 * since its hash was recorded, and was written for the same claim — they cannot
 * re-run a trace or check a proof (that is the trust boundary of a JSON artifact
 * in the repository). Record a `fail` honestly; a failed artifact is meaningful
 * evidence too.
 *
 * ── Write safety ────────────────────────────────────────────────────────────
 * The parent directory must already exist (this script never invents a repo
 * layout), and an existing artifact is not replaced without `--force`. Writing
 * uses a same-directory temp file + rename, so a crash cannot leave a half
 * envelope; `--force` removes the old file first on platforms where rename
 * cannot replace (Windows). No writes happen outside `--out`.
 *
 * Zero-dependency ESM; importing this module has no side effects (the CLI runs
 * only on a direct `node scripts/record-artifact.mjs` invocation).
 */

import { realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { MAX_CLAIM_CHARS, claimHash, normalizeClaim, sha256Hex } from '../lib/facts/index.js'

/** Artifact types this recorder can produce. */
export const ARTIFACT_TYPES = Object.freeze(['runtime-trace', 'formal-proof'])

/** Schema id written into a runtime-trace envelope. */
export const RUNTIME_TRACE_SCHEMA = 'dsh-hindsight-tuner/runtime-trace@1'

/** Schema id written into a formal-proof envelope. */
export const FORMAL_PROOF_SCHEMA = 'dsh-hindsight-tuner/formal-proof@1'

/** Summary ceiling (code points) shared by both envelope types. */
export const MAX_SUMMARY_CHARS = 500

/** Checker ceiling (code points) for a formal-proof envelope. */
export const MAX_CHECKER_CHARS = 200

/** Allowed `--result` values (same vocabulary as both envelopes). */
export const ARTIFACT_RESULTS = Object.freeze(['pass', 'fail'])

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const HEAD_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

/**
 * Per-type envelope description.
 *
 * `timestampField` and `resultField` differ between the two schemas on purpose:
 * a trace is "captured" with an "outcome", a proof is "checked" with a "result".
 * Keeping that vocabulary here (rather than branching in three places) is what
 * makes a typo fail at one boundary with one message.
 */
const ENVELOPES = Object.freeze({
  'runtime-trace': Object.freeze({
    type: 'runtime-trace',
    schema: RUNTIME_TRACE_SCHEMA,
    timestampField: 'capturedAt',
    resultField: 'outcome',
    extraFields: Object.freeze(['headSha', 'summary']),
    extraFlags: Object.freeze({ headSha: '--head-sha', checker: '--checker' }),
  }),
  'formal-proof': Object.freeze({
    type: 'formal-proof',
    schema: FORMAL_PROOF_SCHEMA,
    timestampField: 'checkedAt',
    resultField: 'result',
    extraFields: Object.freeze(['checker', 'summary']),
    extraFlags: Object.freeze({ headSha: '--head-sha', checker: '--checker' }),
  }),
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function codePointLength(text) {
  let count = 0
  for (const _ of text) count += 1
  return count
}

/** Error type for user input problems; the CLI prints `message` and exits 1. */
export class ArtifactError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ArtifactError'
  }
}

function fail(message) {
  throw new ArtifactError(message)
}

function trimSingleLine(value, label, max) {
  if (typeof value !== 'string') fail(`${label} must be a string`)
  const text = value.trim()
  if (text === '') fail(`${label} must not be empty (omit the flag instead)`)
  if (CONTROL_CHARS_RE.test(text)) fail(`${label} must be a single line without control characters`)
  if (codePointLength(text) > max) fail(`${label} must be at most ${max} characters`)
  return text
}

function normalizeIso(now) {
  if (now === undefined || now === null) return new Date().toISOString()
  let millis
  if (now instanceof Date) millis = now.getTime()
  else if (typeof now === 'number') millis = now
  else if (typeof now === 'string' && now.trim() !== '') millis = Date.parse(now.trim())
  else millis = Number.NaN
  if (!Number.isFinite(millis)) fail('now must be a Date, epoch-milliseconds number, or an ISO-8601 timestamp')
  return new Date(millis).toISOString()
}

/**
 * Envelope description for one artifact type (frozen copy).
 *
 * @param {'runtime-trace'|'formal-proof'} type
 * @returns {{type: string, schema: string, timestampField: string,
 *   resultField: string, extraFields: string[], extraFlags: object}}
 * @throws {ArtifactError} for an unknown type
 */
export function artifactEnvelopeFor(type) {
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(ENVELOPES, type)) {
    fail(`unknown artifact type ${JSON.stringify(type)}; use one of: ${ARTIFACT_TYPES.join(', ')}`)
  }
  const envelope = ENVELOPES[type]
  return {
    type: envelope.type,
    schema: envelope.schema,
    timestampField: envelope.timestampField,
    resultField: envelope.resultField,
    extraFields: [...envelope.extraFields],
    extraFlags: { ...envelope.extraFlags },
  }
}

/** Stable JSON: sorted top-level keys, 2-space indentation, one trailing newline. */
function stableJson(value) {
  const ordered = {}
  for (const key of Object.keys(value).sort()) ordered[key] = value[key]
  return `${JSON.stringify(ordered, null, 2)}\n`
}

/**
 * Build the claim-bound artifact payload without touching the filesystem.
 *
 * Pure and deterministic when `now` is supplied. The returned `json` is exactly
 * the text the CLI writes (sorted keys, trailing newline); `contentHash` is the
 * sha256 of those UTF-8 bytes, which is what an evidenceRef must carry; `bytes`
 * is the UTF-8 byte length the registry/validators will see.
 *
 * @param {{type: string, claim: string, result: 'pass'|'fail',
 *   headSha?: string, summary?: string, checker?: string,
 *   now?: Date|number|string}} options
 * @returns {{type: string, schema: string, claimHash: string,
 *   contentHash: string, bytes: number, timestamp: string,
 *   envelope: object, json: string}}
 * @throws {ArtifactError} on invalid type/claim/result/flag combination/bounds
 */
export function buildArtifact(options = {}) {
  if (!isPlainObject(options)) fail('buildArtifact requires an options object')
  const envelope = artifactEnvelopeFor(options.type)

  if (typeof options.claim !== 'string') fail('--claim is required')
  const normalizedClaim = normalizeClaim(options.claim)
  const claimChars = codePointLength(normalizedClaim)
  if (claimChars === 0) fail('--claim must not be empty (after whitespace normalization)')
  if (claimChars > MAX_CLAIM_CHARS) fail(`--claim must be at most ${MAX_CLAIM_CHARS} characters`)

  if (typeof options.result !== 'string') fail('--result is required')
  const result = options.result.trim().toLowerCase()
  if (!ARTIFACT_RESULTS.includes(result)) fail(`--result must be one of: ${ARTIFACT_RESULTS.join(', ')}`)

  if (envelope.type !== 'runtime-trace' && options.headSha !== undefined && options.headSha !== null) {
    fail('--head-sha is only valid for --type runtime-trace (formal-proof has no commit pinning)')
  }
  if (envelope.type !== 'formal-proof' && options.checker !== undefined && options.checker !== null) {
    fail('--checker is only valid for --type formal-proof (runtime-trace has no proof checker)')
  }

  let headSha = null
  if (options.headSha !== undefined && options.headSha !== null) {
    if (typeof options.headSha !== 'string') fail('--head-sha must be a hex commit sha')
    const trimmed = options.headSha.trim()
    if (!HEAD_SHA_RE.test(trimmed)) {
      fail('--head-sha must be a 40- or 64-character hexadecimal commit sha')
    }
    headSha = trimmed.toLowerCase()
  }

  const summary = options.summary === undefined || options.summary === null
    ? null
    : trimSingleLine(options.summary, '--summary', MAX_SUMMARY_CHARS)
  const checker = options.checker === undefined || options.checker === null
    ? null
    : trimSingleLine(options.checker, '--checker', MAX_CHECKER_CHARS)

  const built = {
    schema: envelope.schema,
    claimHash: claimHash(normalizedClaim),
    [envelope.resultField]: result,
    [envelope.timestampField]: normalizeIso(options.now),
  }
  if (headSha !== null) built.headSha = headSha
  if (checker !== null) built.checker = checker
  if (summary !== null) built.summary = summary

  const json = stableJson(built)
  const bytes = Buffer.byteLength(json, 'utf8')
  return {
    type: envelope.type,
    schema: envelope.schema,
    claimHash: built.claimHash,
    contentHash: sha256Hex(json),
    bytes,
    timestamp: built[envelope.timestampField],
    envelope: built,
    json,
  }
}

/** Random temp suffix for the atomic write (not security-sensitive). */
function tempSuffix() {
  return `${process.pid.toString(16)}-${Math.random().toString(16).slice(2, 10)}`
}

/**
 * Atomically write the artifact text to `outPath`.
 *
 * Refuses to replace an existing file without `force`, requires an existing
 * parent directory, and writes through a same-directory temp file + rename so a
 * crash cannot leave a half envelope. With `force`, an existing file is removed
 * before the rename because Windows rename semantics differ over an existing
 * destination.
 *
 * @param {string} outPath destination file
 * @param {string} json exact file content (must end with a newline)
 * @param {{force?: boolean}} [options]
 * @returns {string} resolved absolute path written
 * @throws {ArtifactError} on a missing parent, refusal, directory target or I/O error
 */
export function writeArtifact(outPath, json, { force = false } = {}) {
  if (typeof outPath !== 'string' || outPath.trim() === '') fail('--out is required')
  const target = resolve(outPath.trim())
  if (typeof json !== 'string' || !json.endsWith('\n')) fail('artifact content must be JSON text with a trailing newline')

  const parent = dirname(target)
  let parentStats
  try {
    parentStats = statSync(parent)
  } catch {
    fail(`parent directory does not exist: ${parent} (create it first; this script never invents a layout)`)
  }
  if (!parentStats.isDirectory()) fail(`parent path is not a directory: ${parent}`)

  let existing = null
  try {
    existing = statSync(target)
  } catch {
    existing = null
  }
  if (existing !== null && existing.isDirectory()) fail(`output path is a directory: ${target}`)
  if (existing !== null && force !== true) {
    fail(`refusing to overwrite ${target}; pass --force to replace it`)
  }

  const temp = join(parent, `.record-artifact-${tempSuffix()}.tmp`)
  try {
    writeFileSync(temp, json, { encoding: 'utf8', mode: 0o600 })
    try {
      // POSIX rename atomically replaces an existing file; try it first.
      renameSync(temp, target)
    } catch (error) {
      if (existing === null) throw error
      // Windows cannot always replace through rename: remove then retry. The
      // forced path is explicitly destructive, and only reached after --force.
      unlinkSync(target)
      renameSync(temp, target)
    }
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      // Best-effort cleanup; the original error is the actionable one.
    }
    fail(`could not write artifact ${target}: ${error && error.message ? error.message : error}`)
  }
  return target
}

const USAGE = `Usage: node scripts/record-artifact.mjs --type <runtime-trace|formal-proof>
       --claim "<same claim as the fact>" --result <pass|fail> --out <file> [options]

Write a claim-bound evidence artifact for the Fact Registry. The envelope's
claimHash is the registry claim hash (NFKC + collapsed whitespace + sha256), so
it matches the fact without hand-computing anything. The printed contentHash is
the sha256 of the file bytes and is what the fact's evidenceRef must carry,
together with the repo-relative uri.

Options:
  --type <type>       runtime-trace (experience facts) or formal-proof (decision)
  --claim <text>      the fact claim, 1..${MAX_CLAIM_CHARS} characters
  --result <value>    pass or fail (record a fail honestly)
  --out <file>        destination file; the parent directory must already exist
  --head-sha <hex>    runtime-trace only: 40- or 64-character commit sha
  --summary <text>    optional summary, at most ${MAX_SUMMARY_CHARS} characters, single line
  --checker <text>    formal-proof only: checker identity, at most ${MAX_CHECKER_CHARS} characters
  --force             replace an existing artifact file
  --json              print {path,type,claimHash,contentHash,bytes} instead of text
  --help, -h          show this help

Exit codes: 0 = artifact written; 1 = invalid arguments or a write failure.
The artifact is self-asserted evidence: the validators can bind it to the claim
and prove the bytes did not change, but they cannot re-run a trace or check a
proof. No claim text is written to the artifact or printed by this script.`

const VALUE_FLAGS = new Map([
  ['--type', 'type'],
  ['--claim', 'claim'],
  ['--result', 'result'],
  ['--out', 'out'],
  ['--head-sha', 'headSha'],
  ['--summary', 'summary'],
  ['--checker', 'checker'],
])

const BOOLEAN_FLAGS = new Map([
  ['--force', 'force'],
  ['--json', 'json'],
])

/**
 * Parse argv into options. Throws `ArtifactError` with an actionable message on
 * usage errors; the caller prints it and exits 1.
 */
export function parseArgs(argv) {
  const options = {
    help: false,
    type: null,
    claim: null,
    result: null,
    out: null,
    headSha: null,
    summary: null,
    checker: null,
    force: false,
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const valueKey = VALUE_FLAGS.get(arg)
    if (valueKey) {
      if (options[valueKey] !== null) fail(`${arg} was given more than once`)
      const value = argv[index + 1]
      if (value === undefined) fail(`${arg} requires a value`)
      options[valueKey] = value
      index += 1
      continue
    }
    const booleanKey = BOOLEAN_FLAGS.get(arg)
    if (booleanKey) {
      if (options[booleanKey]) fail(`${arg} was given more than once`)
      options[booleanKey] = true
      continue
    }
    if (arg.startsWith('-')) fail(`unknown option ${JSON.stringify(arg)}`)
    fail(`unexpected argument ${JSON.stringify(arg)}`)
  }
  if (!options.help) {
    if (options.type === null) fail('--type is required')
    if (options.claim === null) fail('--claim is required')
    if (options.result === null) fail('--result is required')
    if (options.out === null) fail('--out is required')
  }
  return options
}

function humanSummary(result, target) {
  return [
    `recorded ${result.type} artifact: ${target}`,
    `  claim hash:   ${result.claimHash}`,
    `  content hash: ${result.contentHash}`,
    `  bytes:        ${result.bytes}`,
    `  result:       ${result.envelope[result.envelope.schema === RUNTIME_TRACE_SCHEMA ? 'outcome' : 'result']}`,
    `  timestamp:    ${result.timestamp}`,
    '  evidenceRef:  { type: ' + `"${result.type}", uri: "<repo-relative path>", contentHash: "${result.contentHash}" }`,
  ].join('\n')
}

/**
 * CLI entry point. Returns the process exit code and never throws.
 *
 * @param {string[]} [argv] defaults to process.argv.slice(2)
 * @param {{stdout?: Function, stderr?: Function}} [io] injectable streams for tests
 * @returns {number}
 */
export function main(argv = process.argv.slice(2), io = {}) {
  const stdout = typeof io.stdout === 'function' ? io.stdout : (text) => process.stdout.write(text)
  const stderr = typeof io.stderr === 'function' ? io.stderr : (text) => process.stderr.write(text)

  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    stderr(`record-artifact: ${error.message}\n`)
    stderr('Run `node scripts/record-artifact.mjs --help` for usage.\n')
    return 1
  }
  if (options.help) {
    stdout(`${USAGE}\n`)
    return 0
  }

  let artifact
  let target
  try {
    artifact = buildArtifact({
      type: options.type,
      claim: options.claim,
      result: options.result,
      headSha: options.headSha,
      summary: options.summary,
      checker: options.checker,
    })
    target = writeArtifact(options.out, artifact.json, { force: options.force })
  } catch (error) {
    stderr(`record-artifact: ${error && error.message ? error.message : error}\n`)
    return 1
  }

  if (options.json) {
    stdout(`${JSON.stringify({
      path: target,
      type: artifact.type,
      claimHash: artifact.claimHash,
      contentHash: artifact.contentHash,
      bytes: artifact.bytes,
    })}\n`)
  } else {
    stdout(`${humanSummary(artifact, target)}\n`)
  }
  return 0
}

function canonicalPath(value) {
  try {
    return realpathSync.native(resolve(value))
  } catch {
    return resolve(value)
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(canonicalPath(process.argv[1])).href
  } catch {
    return false
  }
}

// Importing the module (tests) has no side effects; only a direct invocation
// runs the CLI.
if (invokedDirectly()) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`record-artifact: ${error && error.message ? error.message : error}\n`)
    process.exitCode = 1
  }
}

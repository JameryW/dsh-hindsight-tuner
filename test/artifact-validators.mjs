#!/usr/bin/env node
/**
 * Claim-bound artifact validator tests (v0.36.0): runtime-trace + formal-proof.
 *
 * The failure this pins: `PROMOTION_POLICY` required `runtime-trace` for
 * `experience` facts and `formal-proof` for `decision` facts, but no validator
 * existed, so those evidence types were permanently `unimplemented`. This suite
 * locks the replacement contract:
 *
 * - A passing artifact must be a *workspace* JSON file whose bytes match the
 *   evidence ref `contentHash`, whose envelope matches the strict schema, whose
 *   `claimHash` equals `claimHash(fact.claim)`, and whose recorded
 *   `outcome`/`result` is `pass`.
 * - Hash mismatch and claim mismatch are `fail` (the artifact contradicts the
 *   evidence); malformed/corrupt/unreadable evidence is `unknown`; a recorded
 *   fail is `fail`; `commitSha` pins are unsupported and `unknown`.
 * - Nothing is executed: a command-looking `checker` never runs, and no claim
 *   text, summary, checker or raw body is echoed into journaled reasons/details.
 * - The two validators are registered in the default registry, honest coverage
 *   gaps are empty, and the promotion policy accepts a passing artifact and
 *   rejects failing/mismatched/unknown ones.
 *
 * Scratch mkdtemp workspace only, no Git, no network, no writes outside the temp
 * dir. Run: `node test/artifact-validators.mjs`.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { claimHash } from '../lib/facts/model.js'
import { evaluatePromotion } from '../lib/facts/promotion.js'
import {
  ARTIFACT_EVIDENCE_TYPES,
  DEFAULT_MAX_ARTIFACT_BYTES,
  FORMAL_PROOF_METHOD,
  FORMAL_PROOF_SCHEMA,
  FORMAL_PROOF_VALIDATOR_ID,
  HARD_MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_SUMMARY_CHARS,
  MAX_PROOF_CHECKER_CHARS,
  RUNTIME_TRACE_METHOD,
  RUNTIME_TRACE_SCHEMA,
  RUNTIME_TRACE_VALIDATOR_ID,
  createFormalProofValidator,
  createRuntimeTraceValidator,
} from '../lib/validators/artifact.js'
import {
  UNIMPLEMENTED_EVIDENCE_TYPES,
  VALIDATOR_IDS,
  coverageGaps,
  createDefaultValidatorRegistry,
} from '../lib/validators/index.js'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-artifact-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const workspace = join(scratch, 'workspace')
mkdirSync(workspace)
const outsideDir = join(scratch, 'outside')
mkdirSync(outsideDir)
writeFileSync(join(outsideDir, 'outside-trace.json'), '{}')

const NOW = Date.parse('2026-01-02T03:04:05.000Z')
const NOW_ISO = new Date(NOW).toISOString()
const CLAIM = 'The JSON parser rejects a trailing comma in object literals'

let checks = 0
let skipped = 0

function check(name, body) {
  try {
    body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Write a JSON artifact and return an evidence-ref-compatible descriptor. */
function writeArtifact(name, value) {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8')
  writeFileSync(join(workspace, name), bytes)
  return { uri: name, contentHash: sha256(bytes), bytes }
}

/** Write raw (possibly malformed) bytes and return the descriptor. */
function writeRaw(name, text) {
  const bytes = Buffer.from(text, 'utf8')
  writeFileSync(join(workspace, name), bytes)
  return { uri: name, contentHash: sha256(bytes), bytes }
}

function runtimeEnvelope(overrides = {}) {
  return {
    schema: RUNTIME_TRACE_SCHEMA,
    claimHash: claimHash(CLAIM),
    outcome: 'pass',
    capturedAt: NOW_ISO,
    summary: 'captured a passing run of the parser fixture',
    ...overrides,
  }
}

function proofEnvelope(overrides = {}) {
  return {
    schema: FORMAL_PROOF_SCHEMA,
    claimHash: claimHash(CLAIM),
    result: 'pass',
    checkedAt: NOW_ISO,
    checker: 'fixture-proof-checker',
    summary: 'checked the parser invariant on the fixture model',
    ...overrides,
  }
}

const context = { cwd: workspace, now: NOW }
const registry = createDefaultValidatorRegistry({ clock: () => new Date(NOW) })

function traceFact(evidenceRefs, overrides = {}) {
  return { type: 'experience', claim: CLAIM, scope: { projectId: 'artifact-project' }, evidenceRefs, ...overrides }
}

function proofFact(evidenceRefs, overrides = {}) {
  return { type: 'decision', claim: CLAIM, scope: { projectId: 'artifact-project' }, evidenceRefs, ...overrides }
}

function traceRef(artifact, overrides = {}) {
  return { type: 'runtime-trace', uri: artifact.uri, contentHash: artifact.contentHash, ...overrides }
}

function proofRef(artifact, overrides = {}) {
  return { type: 'formal-proof', uri: artifact.uri, contentHash: artifact.contentHash, ...overrides }
}

// ---------------------------------------------------------------------------
// 1. Happy paths
// ---------------------------------------------------------------------------
await checkAsync('a valid runtime-trace artifact passes', async () => {
  const artifact = writeArtifact('runtime-pass.json', runtimeEnvelope())
  const report = await registry.validateAll(traceFact([traceRef(artifact)]), context)
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(report.coverage.percent, 100)
  assert.equal(report.allPassed, true)
  const result = report.results[0]
  assert.equal(result.validatorId, RUNTIME_TRACE_VALIDATOR_ID)
  assert.equal(result.method, RUNTIME_TRACE_METHOD)
  assert.equal(result.details.claimBound, true)
  assert.equal(result.details.schema, RUNTIME_TRACE_SCHEMA)
  assert.equal(result.details.path, 'runtime-pass.json')
  assert.equal(result.details.size, artifact.bytes.length)
})

await checkAsync('a valid formal-proof artifact passes', async () => {
  const artifact = writeArtifact('proof-pass.json', proofEnvelope())
  const report = await registry.validateAll(proofFact([proofRef(artifact)]), context)
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(report.allPassed, true)
  assert.equal(report.results[0].validatorId, FORMAL_PROOF_VALIDATOR_ID)
  assert.equal(report.results[0].method, FORMAL_PROOF_METHOD)
  assert.equal(report.results[0].details.schema, FORMAL_PROOF_SCHEMA)
})

await checkAsync('one fact can carry both artifact evidence types', async () => {
  const trace = writeArtifact('both-trace.json', runtimeEnvelope())
  const proof = writeArtifact('both-proof.json', proofEnvelope())
  const report = await registry.validateAll(proofFact([
    traceRef(trace),
    proofRef(proof),
  ]), context)
  assert.equal(report.coverage.total, 2)
  assert.equal(report.coverage.passed, 2)
  assert.deepEqual(report.results.map((result) => result.validatorId), [RUNTIME_TRACE_VALIDATOR_ID, FORMAL_PROOF_VALIDATOR_ID])
  assert.equal(report.allPassed, true)
})

// ---------------------------------------------------------------------------
// 2. Hash and readability
// ---------------------------------------------------------------------------
await checkAsync('a stored content hash mismatch fails', async () => {
  const artifact = writeArtifact('runtime-wrong-hash.json', runtimeEnvelope())
  const report = await registry.validateAll(traceFact([
    traceRef(artifact, { contentHash: sha256('not the artifact') }),
  ]), context)
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(report.results[0].details.reason, 'content hash mismatch')
  assert.equal(report.results[0].details.expected, sha256('not the artifact'))
  assert.equal(report.results[0].details.actual, artifact.contentHash)
  assert.equal(report.anyFailed, true)
})

await checkAsync('missing or malformed contentHash is unknown', async () => {
  const artifact = writeArtifact('runtime-no-hash.json', runtimeEnvelope())
  const missing = await registry.validateAll(traceFact([{ type: 'runtime-trace', uri: artifact.uri }]), context)
  assert.equal(missing.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(missing.results[0].details.reason, 'no stored hash')

  const malformed = await registry.validateAll(traceFact([
    traceRef(artifact, { contentHash: 'deadbeef' }),
  ]), context)
  assert.equal(malformed.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(malformed.results[0].details.reason.includes('invalid stored contentHash'))
})

await checkAsync('missing file, non-file and unreadable artifacts are unknown', async () => {
  const missing = await registry.validateAll(traceFact([
    { type: 'runtime-trace', uri: 'does-not-exist.json', contentHash: sha256('x') },
  ]), context)
  assert.equal(missing.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(missing.results[0].details.reason, 'artifact file not found')

  mkdirSync(join(workspace, 'artifact-dir'))
  const directory = await registry.validateAll(traceFact([
    { type: 'runtime-trace', uri: 'artifact-dir', contentHash: sha256('x') },
  ]), context)
  assert.equal(directory.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(directory.results[0].details.reason, 'artifact path is not a regular file')

  const artifact = writeArtifact('runtime-read-error.json', runtimeEnvelope())
  const unreadable = await registry.validateAll(traceFact([traceRef(artifact)]), {
    cwd: workspace,
    now: NOW,
    readFile: () => {
      throw new Error('EACCES: permission denied')
    },
  })
  assert.equal(unreadable.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(unreadable.results[0].details.reason.includes('artifact could not be read'))

  const noCwd = await registry.validateAll(traceFact([traceRef(artifact)]), { now: NOW })
  assert.equal(noCwd.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(noCwd.results[0].details.reason.includes('no cwd'))
})

await checkAsync('oversized artifacts are unknown and the read ceiling is bounded', async () => {
  const artifact = writeArtifact('runtime-large.json', runtimeEnvelope({ summary: 's'.repeat(MAX_ARTIFACT_SUMMARY_CHARS) }))
  const capped = await registry.validateAll(traceFact([traceRef(artifact)]), {
    cwd: workspace,
    now: NOW,
    maxArtifactBytes: 100,
  })
  assert.equal(capped.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(capped.results[0].details.reason.includes('exceeds maxArtifactBytes'))
  assert.equal(capped.results[0].details.maxArtifactBytes, 100)

  // Invalid/absent ceiling falls back to the documented default; a huge caller
  // value is clamped to the hard cap but still accepts a small artifact.
  const fallback = await registry.validateAll(traceFact([traceRef(artifact)]), {
    cwd: workspace,
    now: NOW,
    maxArtifactBytes: -5,
  })
  assert.equal(fallback.coverage.evidenceRefs[0].status, 'pass')
  const clamped = await registry.validateAll(traceFact([traceRef(artifact)]), {
    cwd: workspace,
    now: NOW,
    maxArtifactBytes: HARD_MAX_ARTIFACT_BYTES * 2,
  })
  assert.equal(clamped.coverage.evidenceRefs[0].status, 'pass')
})

// ---------------------------------------------------------------------------
// 3. Path safety
// ---------------------------------------------------------------------------
await checkAsync('absolute and traversal artifact paths are rejected', async () => {
  const artifact = writeArtifact('runtime-path.json', runtimeEnvelope())
  for (const uri of ['/etc/passwd', '../outside/outside-trace.json', '..\\outside\\outside-trace.json', 'C:\\Windows\\artifact.json']) {
    const report = await registry.validateAll(traceFact([
      { type: 'runtime-trace', uri, contentHash: artifact.contentHash },
    ]), context)
    assert.equal(report.coverage.evidenceRefs[0].status, 'fail', `${uri} must fail`)
    const reason = report.results[0].details.reason
    assert.ok(reason.includes('absolute') || reason.includes('traversal'), `${uri}: unexpected reason ${reason}`)
  }
})

let symlinksAvailable = true
try {
  symlinkSync(join(outsideDir, 'outside-trace.json'), join(workspace, 'escape-trace.json'), 'file')
} catch {
  symlinksAvailable = false
}
if (!symlinksAvailable) {
  skipped += 1
  console.log('skip artifact symlink containment checks (symlink creation is not permitted on this platform)')
}

if (symlinksAvailable) {
  await checkAsync('a symlink escaping the workspace fails; an internal symlink is followed', async () => {
    const outside = writeArtifact('runtime-symlink-target.json', runtimeEnvelope())
    const escaping = await registry.validateAll(traceFact([
      { type: 'runtime-trace', uri: 'escape-trace.json', contentHash: outside.contentHash },
    ]), context)
    assert.equal(escaping.coverage.evidenceRefs[0].status, 'fail')
    assert.equal(escaping.results[0].details.reason, 'symlink escapes the workspace')

    symlinkSync(join(workspace, outside.uri), join(workspace, 'internal-trace.json'), 'file')
    const internal = await registry.validateAll(traceFact([
      { type: 'runtime-trace', uri: 'internal-trace.json', contentHash: outside.contentHash },
    ]), context)
    assert.equal(internal.coverage.evidenceRefs[0].status, 'pass')
  })
}

// ---------------------------------------------------------------------------
// 4. Envelope strictness
// ---------------------------------------------------------------------------
await checkAsync('invalid JSON and invalid UTF-8 are unknown', async () => {
  const brokenJson = writeRaw('runtime-broken.json', '{"schema": "nope", "claimHash":')
  const report = await registry.validateAll(traceFact([traceRef(brokenJson)]), context)
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(report.results[0].details.reason, 'artifact is not valid JSON')

  const invalidUtf8Bytes = Buffer.from([0x7b, 0xff, 0xfe, 0x7d])
  writeFileSync(join(workspace, 'runtime-binary.json'), invalidUtf8Bytes)
  const binary = await registry.validateAll(traceFact([
    { type: 'runtime-trace', uri: 'runtime-binary.json', contentHash: sha256(invalidUtf8Bytes) },
  ]), context)
  assert.equal(binary.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(binary.results[0].details.reason, 'artifact is not valid UTF-8 text')
})

await checkAsync('wrong schema, unknown fields and bad field types are unknown', async () => {
  const cases = [
    ['wrong-schema', runtimeEnvelope({ schema: 'dsh-hindsight-tuner/runtime-trace@9' }), 'schema must be'],
    ['unknown-field', { ...runtimeEnvelope(), extra: 'nope' }, 'unsupported field(s): extra'],
    ['bad-outcome', runtimeEnvelope({ outcome: 'passed' }), 'outcome must be "pass" or "fail"'],
    ['bad-timestamp', runtimeEnvelope({ capturedAt: 'yesterday' }), 'capturedAt must be an ISO-8601'],
    ['bad-head-sha', runtimeEnvelope({ headSha: 'abc123' }), 'headSha must be a 40 or 64 character hex'],
    ['long-summary', runtimeEnvelope({ summary: 's'.repeat(MAX_ARTIFACT_SUMMARY_CHARS + 1) }), 'summary must be a string of at most'],
    ['missing-claim-hash', (() => { const value = runtimeEnvelope(); delete value.claimHash; return value })(), 'claimHash must be 64 hex'],
  ]
  for (const [name, envelope, expected] of cases) {
    const artifact = writeArtifact(`runtime-${name}.json`, envelope)
    const report = await registry.validateAll(traceFact([traceRef(artifact)]), context)
    assert.equal(report.coverage.evidenceRefs[0].status, 'unknown', `${name} must be unknown`)
    assert.ok(report.results[0].details.reason.includes(expected), `${name}: ${report.results[0].details.reason}`)
  }

  const badProof = writeArtifact('proof-bad-result.json', proofEnvelope({ result: 'ok' }))
  const proofReport = await registry.validateAll(proofFact([proofRef(badProof)]), context)
  assert.equal(proofReport.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(proofReport.results[0].details.reason.includes('result must be "pass" or "fail"'))

  const longChecker = writeArtifact('proof-long-checker.json', proofEnvelope({ checker: 'c'.repeat(MAX_PROOF_CHECKER_CHARS + 1) }))
  const checkerReport = await registry.validateAll(proofFact([proofRef(longChecker)]), context)
  assert.equal(checkerReport.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(checkerReport.results[0].details.reason.includes('checker must be a string of at most'))
})

await checkAsync('valid envelope bounds are accepted', async () => {
  const trace = writeArtifact('runtime-bounds.json', runtimeEnvelope({
    capturedAt: '2026-01-02T03:04:05+08:00',
    headSha: 'b'.repeat(64),
    summary: 's'.repeat(MAX_ARTIFACT_SUMMARY_CHARS),
  }))
  const traceReport = await registry.validateAll(traceFact([traceRef(trace)]), context)
  assert.equal(traceReport.coverage.evidenceRefs[0].status, 'pass')

  const proof = writeArtifact('proof-bounds.json', proofEnvelope({ checker: 'c'.repeat(MAX_PROOF_CHECKER_CHARS) }))
  const proofReport = await registry.validateAll(proofFact([proofRef(proof)]), context)
  assert.equal(proofReport.coverage.evidenceRefs[0].status, 'pass')
})

// ---------------------------------------------------------------------------
// 5. Claim binding and recorded outcome
// ---------------------------------------------------------------------------
await checkAsync('an artifact bound to a different claim fails', async () => {
  const artifact = writeArtifact('runtime-other-claim.json', runtimeEnvelope({ claimHash: claimHash('A different claim') }))
  const report = await registry.validateAll(traceFact([traceRef(artifact)]), context)
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.ok(report.results[0].details.reason.includes('claimHash does not match the fact claim'))
  assert.equal(report.anyFailed, true)
})

await checkAsync('a recorded failing outcome/result fails', async () => {
  const trace = writeArtifact('runtime-fail.json', runtimeEnvelope({ outcome: 'fail' }))
  const traceReport = await registry.validateAll(traceFact([traceRef(trace)]), context)
  assert.equal(traceReport.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(traceReport.results[0].details.reason, 'recorded runtime trace outcome is fail')

  const proof = writeArtifact('proof-fail.json', proofEnvelope({ result: 'fail' }))
  const proofReport = await registry.validateAll(proofFact([proofRef(proof)]), context)
  assert.equal(proofReport.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(proofReport.results[0].details.reason, 'recorded formal proof result is fail')
})

await checkAsync('a commitSha-pinned artifact ref is explicitly unsupported', async () => {
  const artifact = writeArtifact('runtime-pinned.json', runtimeEnvelope())
  const report = await registry.validateAll(traceFact([
    traceRef(artifact, { commitSha: 'a'.repeat(40) }),
  ]), context)
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(report.results[0].details.reason.includes('commitSha is not supported'))
})

// ---------------------------------------------------------------------------
// 6. Trust boundary: no execution, no echoes, determinism, never throws
// ---------------------------------------------------------------------------
await checkAsync('a command-looking checker is never executed', async () => {
  const marker = join(scratch, 'executed-by-artifact-validator.txt')
  const command = `node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')"`
  const artifact = writeArtifact('proof-command.json', proofEnvelope({ checker: command }))
  const report = await registry.validateAll(proofFact([proofRef(artifact)]), context)
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(existsSync(marker), false, 'the artifact checker must never run')
})

await checkAsync('reasons and details never echo claim text, summaries, checkers or bodies', async () => {
  const claimSecret = 'CLAIM-SECRET-do-not-echo'
  const summarySecret = 'SUMMARY-SECRET-do-not-echo'
  const checkerSecret = 'CHECKER-SECRET-do-not-echo'
  const artifact = writeArtifact('runtime-secret.json', runtimeEnvelope({
    claimHash: claimHash('A different claim'),
    summary: summarySecret,
  }))
  const report = await registry.validateAll(traceFact([traceRef(artifact)], { claim: claimSecret }), context)
  const serialized = JSON.stringify(report)
  assert.equal(report.results[0].status, 'fail')
  for (const secret of [claimSecret, summarySecret, checkerSecret]) {
    assert.equal(serialized.includes(secret), false, `report leaked ${secret}`)
  }

  const bodySecret = 'BODY-SECRET-do-not-echo'
  const raw = writeRaw('runtime-secret-body.json', `{ ${bodySecret}: `)
  const rawReport = await registry.validateAll(traceFact([traceRef(raw)]), context)
  assert.equal(JSON.stringify(rawReport).includes(bodySecret), false, 'report leaked the artifact body')
})

await checkAsync('validation is deterministic for identical inputs', async () => {
  const artifact = writeArtifact('runtime-deterministic.json', runtimeEnvelope())
  const fact = traceFact([traceRef(artifact)])
  const first = await registry.validateAll(fact, context)
  const second = await registry.validateAll(fact, context)
  assert.deepEqual(second, first)
  assert.equal(first.checkedAt, NOW_ISO)
})

await checkAsync('the validators never throw on malformed input', async () => {
  const traceValidator = createRuntimeTraceValidator()
  const proofValidator = createFormalProofValidator()
  const cases = [
    [traceValidator, null, undefined],
    [traceValidator, undefined, undefined],
    [traceValidator, { evidenceRefs: 'nope' }, undefined],
    [proofValidator, { claim: 42, evidenceRefs: [{ type: 'formal-proof', uri: 'proof-pass.json', contentHash: 'a'.repeat(64) }] }, { cwd: workspace }],
    [proofValidator, { evidenceRefs: [{ type: 'formal-proof', uri: 'proof-pass.json' }] }, { cwd: workspace, readFile: () => { throw new Error('boom') } }],
  ]
  for (const [validator, fact, ctx] of cases) {
    const result = await validator.validate(fact, ctx)
    assert.ok(['pass', 'fail', 'unknown'].includes(result.status))
  }
  const report = await registry.validateAll(null, context)
  assert.equal(report.coverage.total, 0)
  assert.equal(report.allPassed, false)
})

// ---------------------------------------------------------------------------
// 7. Registration and honest coverage
// ---------------------------------------------------------------------------
check('both artifact validators are registered and coverage gaps are empty', () => {
  assert.deepEqual(ARTIFACT_EVIDENCE_TYPES, ['runtime-trace', 'formal-proof'])
  assert.deepEqual(UNIMPLEMENTED_EVIDENCE_TYPES, [])
  assert.equal(VALIDATOR_IDS.runtimeTrace, RUNTIME_TRACE_VALIDATOR_ID)
  assert.equal(VALIDATOR_IDS.formalProof, FORMAL_PROOF_VALIDATOR_ID)
  assert.equal(DEFAULT_MAX_ARTIFACT_BYTES, 256 * 1024)
  assert.equal(HARD_MAX_ARTIFACT_BYTES, 5 * 1024 * 1024)

  const ids = createDefaultValidatorRegistry().list().map((validator) => validator.id)
  assert.equal(ids.includes(RUNTIME_TRACE_VALIDATOR_ID), true)
  assert.equal(ids.includes(FORMAL_PROOF_VALIDATOR_ID), true)
  assert.equal(registry.supports(traceFact([{ type: 'runtime-trace', uri: 'x.json', commitSha: 'a'.repeat(40) }])), true)

  const gaps = coverageGaps()
  assert.deepEqual(gaps.unimplemented, [])
  const traceGap = gaps.implemented.find((entry) => entry.type === 'runtime-trace')
  assert.deepEqual(traceGap.validatorIds, [RUNTIME_TRACE_VALIDATOR_ID])
  assert.ok(traceGap.note.includes('claim-bound'))
  const proofGap = gaps.implemented.find((entry) => entry.type === 'formal-proof')
  assert.deepEqual(proofGap.validatorIds, [FORMAL_PROOF_VALIDATOR_ID])
  assert.ok(proofGap.note.includes('never machine-checked'))
  const notes = gaps.notes.join('\n')
  assert.ok(notes.includes('recorded artifacts'))
  assert.ok(notes.includes('256 KiB'))
})

// ---------------------------------------------------------------------------
// 8. Promotion integration
// ---------------------------------------------------------------------------
await checkAsync('a passing artifact satisfies the promotion policy', async () => {
  const trace = writeArtifact('promote-trace.json', runtimeEnvelope())
  const experience = traceFact([traceRef(trace)])
  const traceReport = await registry.validateAll(experience, context)
  assert.equal(traceReport.allPassed, true)
  const experienceDecision = evaluatePromotion(experience, { validationResults: traceReport, now: NOW })
  assert.equal(experienceDecision.status, 'verified')
  assert.equal(experienceDecision.coverage.percent, 100)
  assert.equal(experienceDecision.evidence[0].validatorId, RUNTIME_TRACE_VALIDATOR_ID)

  const proof = writeArtifact('promote-proof.json', proofEnvelope())
  const decision = proofFact([proofRef(proof)])
  const proofReport = await registry.validateAll(decision, context)
  assert.equal(proofReport.allPassed, true)
  const decisionDecision = evaluatePromotion(decision, { validationResults: proofReport, now: NOW })
  assert.equal(decisionDecision.status, 'verified')
  assert.equal(decisionDecision.evidence[0].validatorId, FORMAL_PROOF_VALIDATOR_ID)
})

await checkAsync('failing, mismatched and unknown artifacts block promotion', async () => {
  const traceFail = writeArtifact('promote-trace-fail.json', runtimeEnvelope({ outcome: 'fail' }))
  const failedFact = traceFact([traceRef(traceFail)])
  const failedReport = await registry.validateAll(failedFact, context)
  const failedDecision = evaluatePromotion(failedFact, { validationResults: failedReport, now: NOW })
  assert.equal(failedDecision.status, 'quarantined')
  assert.equal(failedDecision.coverage.failed, 1)

  const proofOtherClaim = writeArtifact('promote-proof-other-claim.json', proofEnvelope({ claimHash: claimHash('A different decision claim') }))
  const mismatchFact = proofFact([proofRef(proofOtherClaim)])
  const mismatchReport = await registry.validateAll(mismatchFact, context)
  const mismatchDecision = evaluatePromotion(mismatchFact, { validationResults: mismatchReport, now: NOW })
  assert.equal(mismatchDecision.status, 'quarantined')

  const missingFact = traceFact([{ type: 'runtime-trace', uri: 'missing-promote-trace.json', contentHash: sha256('x') }])
  const missingReport = await registry.validateAll(missingFact, context)
  const missingDecision = evaluatePromotion(missingFact, { validationResults: missingReport, now: NOW })
  assert.equal(missingDecision.status, 'unverified', 'an unverifiable artifact is a coverage gap, not evidence')
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\nartifact-validators: ${checks} checks passed${skipped > 0 ? `, ${skipped} skipped` : ''}`)

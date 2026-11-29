#!/usr/bin/env node
/**
 * Claim-bound artifact recorder regression test (v0.36.0).
 *
 * What this pins:
 *
 * - `buildArtifact()`: strict per-type envelopes (runtime-trace `capturedAt` +
 *   `outcome`, formal-proof `checkedAt` + `result`), sorted keys, trailing
 *   newline, claimHash from `lib/facts/model.js#claimHash` (NFKC/whitespace
 *   normalized), contentHash/bytes of the exact UTF-8 bytes, deterministic
 *   `now`, and rejection of invalid type/result/headSha/summary/checker/flag
 *   combinations.
 * - `writeArtifact()`/CLI: runtime and formal artifacts on disk, `--json`
 *   convenience shape, overwrite refusal without `--force` and replacement with
 *   it, a missing parent directory refused without inventing anything, bad
 *   arguments exiting 1, and no user-home/registry writes.
 * - End-to-end (when the v0.36 artifact validators exist): an artifact produced
 *   by this recorder validates and promotes an `experience` fact (runtime-trace)
 *   and a `decision` fact (formal-proof); a recorded `fail` does not promote.
 *
 * Everything is written under a scratch temp directory. Zero dependencies; run:
 * `node test/artifact-recorder.mjs`.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const HERE = import.meta.dirname
const ROOT = resolve(HERE, '..')
const SCRIPT = join(ROOT, 'scripts', 'record-artifact.mjs')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-artifact-recorder-'))

const ENV_KEYS = ['DSH_HOME', 'HINDSIGHT_TUNER_FACT_DIR', 'HINDSIGHT_CONFIG']
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
process.env.DSH_HOME = join(scratch, 'dsh-home')
process.env.HINDSIGHT_TUNER_FACT_DIR = join(scratch, 'fact-dir')
delete process.env.HINDSIGHT_CONFIG

process.on('exit', () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(scratch, { recursive: true, force: true })
})

const {
  ARTIFACT_RESULTS,
  ARTIFACT_TYPES,
  ArtifactError,
  FORMAL_PROOF_SCHEMA,
  MAX_CHECKER_CHARS,
  MAX_SUMMARY_CHARS,
  RUNTIME_TRACE_SCHEMA,
  artifactEnvelopeFor,
  buildArtifact,
  writeArtifact,
} = await import('../scripts/record-artifact.mjs')
const { claimHash, normalizeClaim, sha256Hex } = await import('../lib/facts/index.js')

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function skip(name, reason) {
  skipped += 1
  console.log(`skip ${name} (${reason})`)
}

function runCli(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: {
      ...process.env,
      DSH_HOME: join(scratch, 'dsh-home'),
      HINDSIGHT_TUNER_FACT_DIR: join(scratch, 'fact-dir'),
      ...extraEnv,
    },
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function sha256Bytes(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function fileArtifact(path) {
  const raw = readFileSync(path)
  return { raw, bytes: raw.length, contentHash: sha256Bytes(raw), parsed: JSON.parse(raw.toString('utf8')) }
}

const FIXED_NOW = 1_700_000_000_000
const FIXED_ISO = new Date(FIXED_NOW).toISOString()
const RUNTIME_CLAIM = 'The runtime fast path works'
const HEAD_SHA = 'a'.repeat(40)

// ---------------------------------------------------------------------------
// Pure builder
// ---------------------------------------------------------------------------

check('buildArtifact writes the exact runtime-trace envelope with sorted keys', () => {
  assert.deepEqual([...ARTIFACT_TYPES], ['runtime-trace', 'formal-proof'])
  assert.deepEqual([...ARTIFACT_RESULTS], ['pass', 'fail'])
  assert.equal(MAX_SUMMARY_CHARS, 500)
  assert.equal(MAX_CHECKER_CHARS, 200)
  assert.equal(artifactEnvelopeFor('runtime-trace').schema, RUNTIME_TRACE_SCHEMA)
  assert.equal(RUNTIME_TRACE_SCHEMA, 'dsh-hindsight-tuner/runtime-trace@1')
  assert.equal(FORMAL_PROOF_SCHEMA, 'dsh-hindsight-tuner/formal-proof@1')

  const artifact = buildArtifact({
    type: 'runtime-trace',
    claim: RUNTIME_CLAIM,
    result: 'pass',
    headSha: HEAD_SHA,
    summary: 'integration run',
    now: FIXED_NOW,
  })
  const hash = claimHash(RUNTIME_CLAIM)
  assert.equal(artifact.type, 'runtime-trace')
  assert.equal(artifact.claimHash, hash)
  assert.equal(artifact.timestamp, FIXED_ISO)
  assert.equal(artifact.contentHash, sha256Hex(artifact.json))
  assert.equal(artifact.bytes, Buffer.byteLength(artifact.json, 'utf8'))
  const expected = `{
  "capturedAt": ${JSON.stringify(FIXED_ISO)},
  "claimHash": ${JSON.stringify(hash)},
  "headSha": ${JSON.stringify(HEAD_SHA)},
  "outcome": "pass",
  "schema": "dsh-hindsight-tuner/runtime-trace@1",
  "summary": "integration run"
}
`
  assert.equal(artifact.json, expected, 'sorted keys, 2-space JSON and one trailing newline')
  assert.deepEqual(artifact.envelope, JSON.parse(expected))
  assert.deepEqual(Object.keys(artifact.envelope), [
    'schema',
    'claimHash',
    'outcome',
    'capturedAt',
    'headSha',
    'summary',
  ])
})

check('buildArtifact writes the exact formal-proof envelope', () => {
  const artifact = buildArtifact({
    type: 'formal-proof',
    claim: RUNTIME_CLAIM,
    result: 'fail',
    checker: 'coq 8.19',
    summary: 'the invariant proof fails',
    now: FIXED_NOW,
  })
  assert.equal(artifact.schema, FORMAL_PROOF_SCHEMA)
  assert.equal(artifact.envelope.checkedAt, FIXED_ISO)
  assert.equal(artifact.envelope.result, 'fail')
  assert.equal(artifact.envelope.checker, 'coq 8.19')
  assert.equal('capturedAt' in artifact.envelope, false)
  assert.equal('outcome' in artifact.envelope, false)
  assert.equal('headSha' in artifact.envelope, false)
  assert.deepEqual(Object.keys(JSON.parse(artifact.json)), [
    'checkedAt',
    'checker',
    'claimHash',
    'result',
    'schema',
    'summary',
  ])
  assert.equal(artifact.claimHash, claimHash(RUNTIME_CLAIM))
})

check('claimHash uses the registry normalization (NFKC + collapsed whitespace)', () => {
  const messyClaim = '\uFF21\u00a0  runtime\u3000fast\tpath   works \n'
  const normalized = normalizeClaim(messyClaim)
  assert.equal(normalized, 'A runtime fast path works')
  const messy = buildArtifact({ type: 'runtime-trace', claim: messyClaim, result: 'pass', now: FIXED_NOW })
  const clean = buildArtifact({ type: 'runtime-trace', claim: normalized, result: 'pass', now: FIXED_NOW })
  assert.equal(messy.claimHash, claimHash(messyClaim))
  assert.equal(messy.claimHash, claimHash(normalized))
  assert.equal(messy.claimHash, sha256Hex(normalized))
  assert.equal(messy.json, clean.json, 'normalization makes the envelope byte-identical')
  assert.equal(messy.json.includes('runtime fast path'), false, 'the artifact never stores claim text')
})

check('buildArtifact is deterministic for an injected now and validates bounds', () => {
  const first = buildArtifact({ type: 'runtime-trace', claim: RUNTIME_CLAIM, result: 'pass', now: FIXED_NOW })
  const second = buildArtifact({ type: 'runtime-trace', claim: RUNTIME_CLAIM, result: 'pass', now: FIXED_NOW })
  assert.equal(first.json, second.json)
  assert.equal(first.contentHash, second.contentHash)
  const later = buildArtifact({ type: 'runtime-trace', claim: RUNTIME_CLAIM, result: 'pass', now: FIXED_NOW + 1000 })
  assert.equal(later.contentHash === first.contentHash, false)
  assert.match(first.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{2,3}Z$/)
  const automatic = buildArtifact({ type: 'formal-proof', claim: RUNTIME_CLAIM, result: 'pass' })
  assert.equal(Number.isFinite(Date.parse(automatic.timestamp)), true)
  assert.throws(() => buildArtifact({ type: 'other', claim: RUNTIME_CLAIM, result: 'pass' }), ArtifactError)
  assert.throws(() => buildArtifact({ type: 'other', claim: RUNTIME_CLAIM, result: 'pass' }), /unknown artifact type/)
  assert.throws(() => artifactEnvelopeFor('other'), /unknown artifact type/)
})

// ---------------------------------------------------------------------------
// CLI writes
// ---------------------------------------------------------------------------

check('the CLI writes a runtime trace whose recorded contentHash matches the bytes', () => {
  const out = join(scratch, 'artifacts', 'runtime-trace.json')
  mkdirSync(join(scratch, 'artifacts'), { recursive: true })
  const result = runCli([
    '--type',
    'runtime-trace',
    '--claim',
    `  ${RUNTIME_CLAIM}  `,
    '--result',
    'pass',
    '--out',
    out,
    '--head-sha',
    HEAD_SHA,
    '--summary',
    'integration run',
  ])
  assert.equal(result.status, 0, result.stderr)
  const file = fileArtifact(out)
  assert.equal(file.parsed.schema, RUNTIME_TRACE_SCHEMA)
  assert.equal(file.parsed.claimHash, claimHash(RUNTIME_CLAIM))
  assert.equal(file.parsed.outcome, 'pass')
  assert.equal(file.parsed.headSha, HEAD_SHA)
  assert.match(file.parsed.capturedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(file.raw.toString('utf8').endsWith('}\n'), true, 'one trailing newline')
  assert.equal(result.stdout.includes(file.contentHash), true, 'human output names the content hash')
  assert.equal(result.stdout.includes('claim hash:'), true)
  assert.equal(result.stdout.includes(RUNTIME_CLAIM), false, 'the human summary never echoes the claim')
  assert.equal(file.raw.toString('utf8').includes(RUNTIME_CLAIM), false)
})

check('the CLI --json prints the registry-ready artifact facts', () => {
  const out = join(scratch, 'artifacts', 'formal-proof.json')
  const result = runCli([
    '--type',
    'formal-proof',
    '--claim',
    RUNTIME_CLAIM,
    '--result',
    'pass',
    '--out',
    out,
    '--checker',
    'coq 8.19',
    '--summary',
    'checked by hand',
    '--json',
  ])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.deepEqual(Object.keys(payload).sort(), ['bytes', 'claimHash', 'contentHash', 'path', 'type'])
  assert.equal(payload.type, 'formal-proof')
  assert.equal(payload.path, resolve(out))
  assert.equal(payload.claimHash, claimHash(RUNTIME_CLAIM))
  const file = fileArtifact(out)
  assert.equal(payload.contentHash, file.contentHash)
  assert.equal(payload.bytes, file.bytes)
  assert.equal(file.parsed.result, 'pass')
  assert.equal(file.parsed.checker, 'coq 8.19')
  assert.equal(file.parsed.checkedAt, file.parsed.checkedAt)
  assert.equal(Number.isFinite(Date.parse(file.parsed.checkedAt)), true)
})

check('the CLI refuses to overwrite without --force and replaces with it', () => {
  const out = join(scratch, 'artifacts', 'overwrite.json')
  const first = runCli(['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out])
  assert.equal(first.status, 0, first.stderr)
  const before = fileArtifact(out)
  const refused = runCli(['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'fail', '--out', out])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /refusing to overwrite/)
  assert.deepEqual(fileArtifact(out).raw, before.raw, 'the refused run did not touch the file')
  const forced = runCli(['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'fail', '--out', out, '--force'])
  assert.equal(forced.status, 0, forced.stderr)
  const after = fileArtifact(out)
  assert.equal(after.parsed.outcome, 'fail')
  assert.notEqual(after.contentHash, before.contentHash)
})

check('the CLI rejects bad arguments and type/flag combinations with exit 1', () => {
  const out = join(scratch, 'artifacts', 'bad.json')
  const base = ['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out]
  const cases = [
    [['--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out], /--type is required/],
    [['--type', 'runtime-trace', '--result', 'pass', '--out', out], /--claim is required/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--out', out], /--result is required/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass'], /--out is required/],
    [['--type', 'made-up', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out], /unknown artifact type/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'maybe', '--out', out], /--result must be one of/],
    [['--type', 'runtime-trace', '--claim', '   ', '--result', 'pass', '--out', out], /must not be empty/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--head-sha', 'abc'], /40- or 64-character/],
    [['--type', 'formal-proof', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--head-sha', HEAD_SHA], /only valid for --type runtime-trace/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--checker', 'coq'], /only valid for --type formal-proof/],
    [['--type', 'formal-proof', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--checker', 'x'.repeat(MAX_CHECKER_CHARS + 1)], /at most 200 characters/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--summary', 'x'.repeat(MAX_SUMMARY_CHARS + 1)], /at most 500 characters/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--summary', 'two\nlines'], /single line without control characters/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--claim', 'again'], /--claim was given more than once/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, '--nope'], /unknown option/],
    [['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out, 'stray'], /unexpected argument/],
    [['--type'], /--type requires a value/],
  ]
  for (const [args, pattern] of cases) {
    const result = runCli(args)
    assert.equal(result.status, 1, `expected exit 1 for ${JSON.stringify(args)} (stdout: ${result.stdout})`)
    assert.match(result.stderr, pattern)
  }
  assert.equal(existsSync(out), false, 'failed invocations wrote nothing')
})

check('the CLI refuses a missing parent directory without creating it', () => {
  const out = join(scratch, 'does-not-exist', 'artifact.json')
  const result = runCli(['--type', 'runtime-trace', '--claim', RUNTIME_CLAIM, '--result', 'pass', '--out', out])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /parent directory does not exist/)
  assert.equal(existsSync(join(scratch, 'does-not-exist')), false)
})

check('the CLI --help documents the artifact contract and exits 0', () => {
  const result = runCli(['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Usage: node scripts\/record-artifact\.mjs/)
  assert.match(result.stdout, /--head-sha/)
  assert.match(result.stdout, /--checker/)
  assert.match(result.stdout, /Exit codes: 0 = artifact written; 1 = invalid arguments/)
  assert.match(result.stdout, /self-asserted evidence/)
})

check('writeArtifact validates content shape and directory targets', () => {
  const dir = join(scratch, 'unit-write')
  mkdirSync(dir, { recursive: true })
  assert.throws(() => writeArtifact(join(dir, 'a.json'), '{}'), /trailing newline/)
  assert.throws(() => writeArtifact(join(dir, 'a.json'), ''), /trailing newline/)
  assert.throws(() => writeArtifact(dir, '{}\n'), /output path is a directory/)
  assert.throws(() => writeArtifact('', '{}\n'), /--out is required/)
  const target = writeArtifact(join(dir, 'ok.json'), '{"a":1}\n')
  assert.equal(readFileSync(target, 'utf8'), '{"a":1}\n')
})

check('no user-home or default fact-registry writes happen', () => {
  assert.equal(existsSync(process.env.HINDSIGHT_TUNER_FACT_DIR), false, 'the live fact registry stays untouched')
  assert.equal(existsSync(join(process.env.DSH_HOME, 'storages')), false, 'no DSH home storage was created')
  // Every check above wrote only under the scratch tree or to explicit temp dirs.
  assert.equal(existsSync(join(scratch, 'artifacts')), true)
})

// ---------------------------------------------------------------------------
// End-to-end with the v0.36 artifact validators (when they exist)
// ---------------------------------------------------------------------------

async function artifactValidatorsReady() {
  try {
    const { createDefaultValidatorRegistry, coverageGaps } = await import('../lib/validators/index.js')
    const gaps = coverageGaps()
    if (Array.isArray(gaps.unimplemented) && gaps.unimplemented.length > 0) return false
    const registry = createDefaultValidatorRegistry()
    const ids = new Set((registry.list ? registry.list() : []).map((validator) => validator.id))
    return ids.has('runtime-trace') && ids.has('formal-proof')
  } catch {
    return false
  }
}

if (await artifactValidatorsReady()) {
  const { createFactRegistry, createFileFactStore } = await import('../lib/facts/index.js')
  const { createDefaultValidatorRegistry } = await import('../lib/validators/index.js')

  await checkAsync('recorded artifacts promote experience and decision facts end-to-end', async () => {
    const repoDir = join(scratch, 'artifact-repo')
    mkdirSync(join(repoDir, 'artifacts'), { recursive: true })
    const factDir = join(scratch, 'fact-dir-e2e')
    mkdirSync(factDir, { recursive: true })
    const registry = createFactRegistry({ store: createFileFactStore({ dir: factDir }) })
    const validators = createDefaultValidatorRegistry()
    const context = { cwd: repoDir, headSha: 'b'.repeat(40) }
    const claim = 'Recorded artifacts are claim bound'
    const scope = { projectId: 'artifact-e2e' }

    const runtime = buildArtifact({
      type: 'runtime-trace',
      claim,
      result: 'pass',
      summary: 'observed fast path',
      now: FIXED_NOW,
    })
    writeArtifact(join(repoDir, 'artifacts', 'runtime-trace.json'), runtime.json)
    const experience = registry.add({
      type: 'experience',
      claim,
      scope,
      evidenceRefs: [{ type: 'runtime-trace', uri: 'artifacts/runtime-trace.json', contentHash: runtime.contentHash }],
    })
    const runtimeDecision = await registry.promote(experience.factId, { validators, context })
    assert.equal(runtimeDecision.status, 'verified', runtimeDecision.reasons.join('; '))
    assert.equal(registry.get(experience.factId).status, 'verified')

    const proof = buildArtifact({
      type: 'formal-proof',
      claim,
      result: 'pass',
      checker: 'coq',
      now: FIXED_NOW,
    })
    writeArtifact(join(repoDir, 'artifacts', 'formal-proof.json'), proof.json)
    const decision = registry.add({
      type: 'decision',
      claim,
      scope,
      evidenceRefs: [{ type: 'formal-proof', uri: 'artifacts/formal-proof.json', contentHash: proof.contentHash }],
    })
    const proofDecision = await registry.promote(decision.factId, { validators, context })
    assert.equal(proofDecision.status, 'verified', proofDecision.reasons.join('; '))

    // A recorded fail is evidence too, but it must never promote.
    const failed = buildArtifact({ type: 'runtime-trace', claim: 'A different claim', result: 'fail', now: FIXED_NOW })
    writeArtifact(join(repoDir, 'artifacts', 'runtime-fail.json'), failed.json)
    const failingFact = registry.add({
      type: 'experience',
      claim: 'A different claim',
      scope,
      evidenceRefs: [{ type: 'runtime-trace', uri: 'artifacts/runtime-fail.json', contentHash: failed.contentHash }],
    })
    const failingDecision = await registry.promote(failingFact.factId, { validators, context })
    assert.notEqual(failingDecision.status, 'verified')
  })
} else {
  skip(
    'recorded artifacts promote experience and decision facts end-to-end',
    'waiting for the v0.36 artifact validators (lib/validators/artifact.js + default registry wiring)',
  )
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

if (skipped > 0) console.log(`\n${checks} checks passed, ${skipped} skipped`)
else console.log(`\n${checks} checks passed`)

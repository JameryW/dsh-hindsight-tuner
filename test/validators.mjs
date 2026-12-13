#!/usr/bin/env node
/**
 * Validator registry tests (v0.25.0 Fact Registry foundation).
 *
 * What is pinned here, in order of risk:
 *   1. Git evidence: a real temporary repository proves commit/path/blob-hash
 *      checks, and injected runners prove the "git unavailable -> unknown, never
 *      pass" and "no shell, args arrays only" boundaries.
 *   2. Workspace evidence: content hashes pass only on a match, and absolute /
 *      traversal / symlink-escape paths are rejected before any read. This is
 *      the path that would otherwise let a fact verify an arbitrary file.
 *   3. Recorded evidence: test results and user confirmations are recorded-only;
 *      a command-looking test uri must never be executed.
 *   4. Coverage: `validateAll` reports 100% only when every ref passes, and refs
 *      with no decisive validator result stay explicit unknowns rather than
 *      being skipped into a false success. (Since v0.36 every evidence type is
 *      implemented; the artifact validators themselves are covered by
 *      `test/artifact-validators.mjs`.)
 *   5. The registry itself: deterministic ordering, non-throwing validation,
 *      stamped validator identity, and JSON-safe detached results.
 *
 * Everything is offline and writes only to a mkdtemp scratch directory; the
 * validators are pure modules with injected I/O and never touch `~/.dsh`.
 * Git-dependent checks are skipped with a note when `git` is absent, and symlink
 * checks are skipped where the platform does not permit symlink creation
 * (Windows without developer mode/privilege). Run: node test/validators.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  createValidator,
  createValidatorRegistry,
  combineValidationResults,
} from '../lib/validators/registry.js'
import { createGitValidator, createGitRunner } from '../lib/validators/git.js'
import { createFileValidator, hashFileSha256 } from '../lib/validators/file.js'
import { createTestValidator } from '../lib/validators/test.js'
import { createHumanValidator } from '../lib/validators/human.js'
import {
  DEFAULT_VALIDATOR_IDS,
  UNIMPLEMENTED_EVIDENCE_TYPES,
  VALIDATOR_IDS,
  coverageGaps,
  createDefaultValidatorRegistry,
} from '../lib/validators/index.js'

// ---------------------------------------------------------------------------
// Scratch workspace
// ---------------------------------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-validators-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const NOW = new Date('2024-05-06T07:08:09.000Z')
const NOW_ISO = NOW.toISOString()
const workspace = join(scratch, 'workspace')
mkdirSync(join(workspace, 'lib'), { recursive: true })
mkdirSync(join(workspace, 'config'), { recursive: true })
mkdirSync(join(workspace, 'docs'), { recursive: true })
mkdirSync(join(scratch, 'not-a-repo'), { recursive: true })

const CODE_ONE = 'export const cap = 300\n'
const CODE_TWO = 'export const cap = 200\nexport const note = "second"\n'
const CONFIG_ONE = '{\n  "maxInjectTokens": 2400\n}\n'
const OUTSIDE_SECRET = 'outside secret\n'

writeFileSync(join(workspace, 'lib', 'code.js'), CODE_ONE)
writeFileSync(join(workspace, 'config', 'settings.json'), CONFIG_ONE)
writeFileSync(join(workspace, 'docs', 'with space.md'), '# spaced docs\n')
writeFileSync(join(workspace, 'drift.txt'), 'committed-version\n')
writeFileSync(join(scratch, 'outside-secret.txt'), OUTSIDE_SECRET)

let passed = 0
let skipped = 0

function check(name, body) {
  try {
    body()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function skipCheck(name, reason) {
  skipped += 1
  console.log(`skip ${name} (${reason})`)
}

function sha256(value) {
  const hash = createHash('sha256')
  hash.update(Buffer.isBuffer(value) ? value : String(value))
  return hash.digest('hex')
}

function factOf(evidenceRefs, extra = {}) {
  return {
    type: 'architecture-fact',
    claim: 'validator fixture claim',
    scope: { projectId: 'validator-test' },
    evidenceRefs,
    ...extra,
  }
}

function defaultContext(extra = {}) {
  return { cwd: workspace, now: NOW, ...extra }
}

// ---------------------------------------------------------------------------
// Git fixture (guarded: git absence is a skip, not a failure)
// ---------------------------------------------------------------------------
let gitAvailable = true
try {
  execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true })
} catch {
  gitAvailable = false
}

/** Environment for fixture Git: drop repository overrides from the caller shell. */
function gitEnvironment() {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key]
  return env
}

function fixtureGit(args) {
  return execFileSync('git', ['-C', workspace, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: gitEnvironment(),
    maxBuffer: 16 * 1024 * 1024,
  })
}

let commitOne = null
let commitTwo = null
if (gitAvailable) {
  try {
    fixtureGit(['init', '-q'])
    fixtureGit(['config', 'user.name', 'Validator Test'])
    fixtureGit(['config', 'user.email', 'validators@example.invalid'])
    fixtureGit(['config', 'core.autocrlf', 'false'])
    fixtureGit(['config', 'commit.gpgsign', 'false'])
    fixtureGit(['add', '-A'])
    fixtureGit(['commit', '-q', '-m', 'feat: initial evidence fixture'])
    commitOne = fixtureGit(['rev-parse', 'HEAD']).toString().trim()
    writeFileSync(join(workspace, 'lib', 'code.js'), CODE_TWO)
    writeFileSync(join(workspace, 'drift.txt'), 'second-version\n')
    fixtureGit(['add', '-A'])
    fixtureGit(['commit', '-q', '-m', 'fix: second evidence fixture'])
    commitTwo = fixtureGit(['rev-parse', 'HEAD']).toString().trim()
  } catch (error) {
    // A crippled git (no identity config allowed, filesystem restrictions)
    // should downgrade the Git checks to skips, not fail the whole suite.
    gitAvailable = false
    commitOne = null
    commitTwo = null
    console.log(`note: git fixture setup failed, git checks will be skipped: ${String(error.message).split('\n')[0]}`)
  }
}
if (!gitAvailable) console.log('skip git evidence checks (git is not available in this environment)')

// Final workspace state is the same whether or not git exists.
writeFileSync(join(workspace, 'lib', 'code.js'), CODE_TWO)
writeFileSync(join(workspace, 'drift.txt'), 'workspace-version\n')

function hashAtCommit(commit, path) {
  const shown = execFileSync('git', ['-C', workspace, 'show', `${commit}:${path}`], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: gitEnvironment(),
  })
  return sha256(shown)
}

async function maybeGit(name, body) {
  if (!gitAvailable) {
    skipped += 1
    console.log(`skip ${name} (git not available)`)
    return
  }
  await checkAsync(name, body)
}

// Symlink fixture: optional on Windows. If creation fails, the two containment
// checks are explicit skips instead of false passes.
let symlinksAvailable = true
try {
  symlinkSync(join(scratch, 'outside-secret.txt'), join(workspace, 'escape.txt'), 'file')
  symlinkSync(join(workspace, 'lib', 'code.js'), join(workspace, 'alias.js'), 'file')
} catch {
  symlinksAvailable = false
  for (const name of ['escape.txt', 'alias.js']) {
    try {
      rmSync(join(workspace, name), { force: true })
    } catch {
      // best effort cleanup only
    }
  }
}

// Hashes of the current workspace state (post fixture writes).
const codeHash = hashFileSha256(join(workspace, 'lib', 'code.js'))
const configHash = hashFileSha256(join(workspace, 'config', 'settings.json'))

const registry = createDefaultValidatorRegistry({ clock: () => NOW })

// ---------------------------------------------------------------------------
// 1. Construction and discovery
// ---------------------------------------------------------------------------
check('createValidator rejects malformed definitions', () => {
  assert.throws(() => createValidator(), TypeError)
  assert.throws(() => createValidator({ id: 'Bad Id', supports: () => true, validate: () => ({}) }), TypeError)
  assert.throws(() => createValidator({ id: 'good', supports: undefined, validate: () => ({}) }), TypeError)
  assert.throws(() => createValidator({ id: 'good', supports: () => true, validate: undefined }), TypeError)
  const validator = createValidator({ id: 'good-id', supports: () => true, validate: () => ({}) })
  assert.equal(validator.id, 'good-id')
  assert.equal(Object.isFrozen(validator), true)
})

check('createValidatorRegistry rejects duplicates and malformed validators', () => {
  const make = (id) => ({ id, supports: () => true, validate: () => ({ status: 'pass' }) })
  assert.throws(() => createValidatorRegistry({ validators: 'nope' }), TypeError)
  assert.throws(() => createValidatorRegistry({ validators: [null] }), TypeError)
  assert.throws(() => createValidatorRegistry({ validators: [make('same'), make('same')] }), TypeError)
  assert.throws(() => createValidatorRegistry({ validators: [{ id: 'x', supports: () => true }] }), TypeError)
  assert.throws(() => createValidatorRegistry({ validators: [{ id: 'x', validate: () => ({}) }] }), TypeError)
})

check('registry discovery is sorted, deterministic and type-aware', () => {
  assert.deepEqual(registry.list().map((validator) => validator.id), ['file', 'formal-proof', 'git', 'human', 'runtime-trace', 'test-result'])
  assert.equal(registry.get('git').id, 'git')
  assert.equal(registry.get('missing'), undefined)
  assert.equal(registry.supports(factOf([{ type: 'test-result', uri: 'x', result: 'pass' }])), true)
  assert.equal(registry.supports(factOf([{ type: 'runtime-trace', uri: 'trace:1' }])), true)
  assert.equal(registry.supports(factOf([{ type: 'formal-proof', uri: 'proof:1' }])), true)
  assert.equal(registry.supports(factOf([{ type: 'runtime-trace', uri: '   ' }])), false, 'an artifact ref needs a uri')
  assert.equal(registry.supports(factOf([])), false)
  assert.deepEqual(
    registry.forFact(factOf([
      { type: 'user-confirmation', uri: 'user:confirmed' },
      { type: 'source-code', uri: 'lib/code.js' },
      { type: 'config-value', uri: 'config/settings.json' },
    ])).map((validator) => validator.id),
    ['file', 'human'],
  )
  assert.equal(combineValidationResults([{ status: 'pass' }, { status: 'unknown' }]).status, 'unknown')
  assert.equal(combineValidationResults([{ status: 'pass' }, { status: 'fail' }]).status, 'fail')
  assert.equal(combineValidationResults([{ status: 'pass' }, { status: 'pass' }]).status, 'pass')
})

// ---------------------------------------------------------------------------
// 2. Git evidence
// ---------------------------------------------------------------------------
await maybeGit('git evidence passes when commit, path and blob hash all hold', async () => {
  const ref = {
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: commitTwo,
    contentHash: hashAtCommit(commitTwo, 'lib/code.js'),
  }
  const report = await registry.validateAll(factOf([ref]), defaultContext())
  assert.equal(report.results.length, 1)
  const [result] = report.results
  assert.equal(result.status, 'pass')
  assert.equal(result.validatorId, 'git')
  assert.equal(result.method, 'git-commit-path-content-hash')
  assert.equal(result.evidenceIndex, 0)
  assert.equal(result.evidenceType, 'git-diff')
  assert.equal(result.checkedAt, NOW_ISO)
  assert.equal(result.details.commitSha, commitTwo)
  assert.equal(result.details.path, 'lib/code.js')
  assert.deepEqual(report.coverage.evidenceRefs, [{
    index: 0,
    type: 'git-diff',
    status: 'pass',
    validatorId: 'git',
    method: 'git-commit-path-content-hash',
    details: { commitSha: commitTwo, path: 'lib/code.js' },
  }])
  assert.deepEqual(
    [report.coverage.total, report.coverage.passed, report.coverage.failed, report.coverage.unknown, report.coverage.percent],
    [1, 1, 0, 0, 100],
  )
  assert.equal(report.allPassed, true)
  assert.equal(report.anyFailed, false)
  assert.deepEqual(report.unknowns, [])
  assert.deepEqual(report.unimplemented, [])
})

await maybeGit('git evidence accepts a path with spaces and an abbreviated commit', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'docs/with space.md',
    commitSha: commitOne.slice(0, 10),
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(report.results[0].method, 'git-commit-path')
})

await maybeGit('git evidence fails for a missing commit', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: '0'.repeat(40),
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.ok(report.results[0].details.reason.includes('commit not found'))
  assert.equal(report.anyFailed, true)
  assert.equal(report.allPassed, false)
})

await maybeGit('git evidence fails for a missing path at the commit', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/absent.js',
    commitSha: commitTwo,
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.ok(report.results[0].details.reason.includes('path not found'))
})

await maybeGit('git evidence fails for a wrong content hash', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: commitTwo,
    contentHash: sha256('not the committed blob'),
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(report.results[0].details.reason, 'content hash mismatch')
  assert.equal(report.results[0].details.expected, sha256('not the committed blob'))
  assert.equal(report.results[0].details.actual, hashAtCommit(commitTwo, 'lib/code.js'))
})

await maybeGit('git evidence fails for a malformed commitSha', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: 'not-a-sha',
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.ok(report.results[0].details.reason.includes('commitSha'))
})

await maybeGit('source-code evidence without a path stays unverified', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: '',
    commitSha: commitTwo,
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(report.results[0].details.reason.includes('repo-relative uri path'))
})

await maybeGit('commit-pinned source-code ignores legitimate working-tree drift', async () => {
  // drift.txt: committed content in commitTwo, different content on disk now.
  const ref = {
    type: 'source-code',
    uri: 'drift.txt',
    commitSha: commitTwo,
    contentHash: hashAtCommit(commitTwo, 'drift.txt'),
  }
  const pinnedFact = factOf([ref])
  assert.deepEqual(registry.forFact(pinnedFact).map((validator) => validator.id), ['git'])
  assert.equal(readFileSync(join(workspace, 'drift.txt'), 'utf8'), 'workspace-version\n')
  const report = await registry.validateAll(pinnedFact, defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
})

await maybeGit('injected git runner is used with argument arrays', async () => {
  const calls = []
  const runner = (args) => {
    calls.push(args)
    return createGitRunner(workspace)(args)
  }
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: commitTwo,
    contentHash: hashAtCommit(commitTwo, 'lib/code.js'),
  }]), defaultContext({ git: runner }))
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(calls.length, 3)
  for (const args of calls) {
    assert.equal(Array.isArray(args), true)
    assert.equal(args.every((arg) => typeof arg === 'string'), true)
  }
  assert.deepEqual(calls[0], ['cat-file', '-e', `${commitTwo}^{commit}`])
  assert.deepEqual(calls[1], ['ls-tree', '-z', commitTwo, '--', 'lib/code.js'])
  assert.deepEqual(calls[2], ['show', `${commitTwo}:lib/code.js`])
})

await maybeGit('unavailable git is unknown, not a failure', async () => {
  const report = await registry.validateAll(factOf([
    { type: 'git-diff', uri: 'lib/code.js', commitSha: commitOne },
    { type: 'source-code', uri: 'lib/code.js', commitSha: commitOne },
  ]), defaultContext({ git: () => null }))
  assert.deepEqual(report.coverage.evidenceRefs.map((entry) => entry.status), ['unknown', 'unknown'])
  assert.equal(report.anyFailed, false)
  assert.equal(report.allPassed, false)
  assert.ok(report.results.every((result) => result.details.reason.includes('git is unavailable')))
  // An unknown result means a validator ran; it is not an implementation gap.
  assert.deepEqual(report.unimplemented, [])
})

await maybeGit('a throwing git runner is unknown, not an exception', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: commitOne,
  }]), defaultContext({ git: () => { throw new Error('spawn git EACCES') } }))
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(report.results[0].details.reason.includes('git is unavailable'))
})

await maybeGit('a non-repository cwd is unknown', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: commitOne,
  }]), { cwd: join(scratch, 'not-a-repo'), now: NOW })
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(report.results[0].details.reason.includes('not a git repository'))
})

await maybeGit('git paths are repository-root-relative even from a subdirectory', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: commitTwo,
    contentHash: hashAtCommit(commitTwo, 'lib/code.js'),
  }]), { cwd: join(workspace, 'docs'), now: NOW })
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
})

await maybeGit('pure-FS git validator resolves commit, path, and contentHash with empty PATH', async () => {
  const expectedHash = hashAtCommit(commitTwo, 'lib/code.js')
  const prevPath = process.env.PATH
  process.env.PATH = ''
  try {
    const pass = await registry.validateAll(factOf([{
      type: 'source-code',
      uri: 'lib/code.js',
      commitSha: commitTwo,
      contentHash: expectedHash,
    }, {
      type: 'git-diff',
      uri: 'docs/with space.md',
      commitSha: commitOne.slice(0, 10),
    }]), { cwd: join(workspace, 'docs'), now: NOW })
    assert.equal(pass.allPassed, true)

    const missingPath = await registry.validateAll(factOf([{
      type: 'source-code',
      uri: 'lib/absent.js',
      commitSha: commitTwo,
    }]), defaultContext())
    assert.equal(missingPath.results[0].status, 'fail')
    assert.ok(missingPath.results[0].details.reason.includes('path not found'))

    const badHash = await registry.validateAll(factOf([{
      type: 'source-code',
      uri: 'lib/code.js',
      commitSha: commitTwo,
      contentHash: '0'.repeat(64),
    }]), defaultContext())
    assert.equal(badHash.results[0].status, 'fail')
    assert.equal(badHash.results[0].details.reason, 'content hash mismatch')
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  }
})

await checkAsync('a git environment error reported by an injected runner is unknown', async () => {
  // Injected runners own their environment signalling; stderr text that means
  // "cannot answer" must stay unknown even though it looks like a failure exit.
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
    commitSha: 'abcdef1234567',
  }]), defaultContext({
    git: () => ({
      ok: false,
      stdout: '',
      stderr: Buffer.from('fatal: detected dubious ownership in repository at /repo'),
      code: 128,
    }),
  }))
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(report.results[0].details.reason.includes('git environment error'))
  assert.equal(report.anyFailed, false)
})

await maybeGit('a traversal or absolute git path is rejected before git runs', async () => {
  const calls = []
  const runner = (args) => {
    calls.push(args)
    return createGitRunner(workspace)(args)
  }
  const context = defaultContext({ git: runner })
  for (const uri of ['/etc/passwd', '../outside-secret.txt', '..\\outside-secret.txt', 'C:\\Windows\\system32\\config']) {
    const report = await registry.validateAll(factOf([{
      type: 'git-diff',
      uri,
      commitSha: commitTwo,
      contentHash: sha256('irrelevant'),
    }]), context)
    assert.equal(report.coverage.evidenceRefs[0].status, 'fail', `${uri} must fail`)
    assert.equal(report.results[0].method, 'git-path')
  }
  assert.equal(calls.length, 0)
})

await maybeGit('inherited GIT_DIR cannot redirect validation', async () => {
  const previousGitDir = process.env.GIT_DIR
  process.env.GIT_DIR = join(scratch, 'not-a-repo')
  try {
    const report = await registry.validateAll(factOf([{
      type: 'git-diff',
      uri: 'lib/code.js',
      commitSha: commitOne,
    }]), defaultContext())
    assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  } finally {
    if (previousGitDir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previousGitDir
  }
})

// ---------------------------------------------------------------------------
// 3. Workspace file evidence
// ---------------------------------------------------------------------------
check('hashFileSha256 matches the crypto hash of the same bytes', () => {
  assert.equal(hashFileSha256(join(workspace, 'lib', 'code.js')), sha256(CODE_TWO))
  assert.equal(hashFileSha256(join(workspace, 'lib', 'code.js')), codeHash)
})

await checkAsync('workspace source-code evidence passes with a matching hash', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/code.js',
    contentHash: codeHash,
  }]), defaultContext())
  assert.equal(report.results.length, 1)
  assert.equal(report.results[0].status, 'pass')
  assert.equal(report.results[0].validatorId, 'file')
  assert.equal(report.results[0].method, 'file-content-hash')
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(report.allPassed, true)
})

await checkAsync('config-value evidence is validated by the file validator', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'config-value',
    uri: 'config/settings.json',
    contentHash: configHash,
  }]), defaultContext())
  assert.equal(report.results[0].status, 'pass')
  assert.equal(report.results[0].validatorId, 'file')
  assert.equal(report.coverage.evidenceRefs[0].type, 'config-value')
})

await checkAsync('a missing stored hash is unknown, never pass', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/code.js',
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(report.results[0].details.reason, 'no stored hash')
  assert.equal(report.allPassed, false)
})

await checkAsync('a wrong workspace hash fails', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/code.js',
    contentHash: sha256('different content'),
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(report.results[0].details.reason, 'content hash mismatch')
  assert.equal(report.anyFailed, true)
})

await checkAsync('a missing workspace file fails', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/absent.js',
    contentHash: codeHash,
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(report.results[0].details.reason, 'file not found')
})

await checkAsync('a directory is not valid file evidence', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'config',
    contentHash: configHash,
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(report.results[0].details.reason, 'path is not a regular file')
})

await checkAsync('oversized files fail before hashing', async () => {
  writeFileSync(join(workspace, 'big.txt'), 'x'.repeat(200))
  let hashCalls = 0
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'big.txt',
    contentHash: sha256('x'.repeat(200)),
  }]), defaultContext({ maxFileBytes: 100, hashFile: () => { hashCalls += 1; return sha256('x'.repeat(200)) } }))
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(report.results[0].method, 'file-size')
  assert.equal(report.results[0].details.maxFileBytes, 100)
  assert.equal(report.results[0].details.size, 200)
  assert.equal(hashCalls, 0, 'the file must not be read past the size ceiling')
})

await checkAsync('absolute and traversal paths are rejected before any read', async () => {
  let hashCalls = 0
  const context = defaultContext({
    hashFile: () => {
      hashCalls += 1
      throw new Error('hashFile must not be called for rejected paths')
    },
  })
  const outsideHash = sha256(OUTSIDE_SECRET)
  for (const uri of ['/etc/passwd', '../outside-secret.txt', '..\\outside-secret.txt', 'C:\\Windows\\system32\\config']) {
    const report = await registry.validateAll(factOf([{
      type: 'source-code',
      uri,
      contentHash: outsideHash,
    }]), context)
    assert.equal(report.coverage.evidenceRefs[0].status, 'fail', `${uri} must fail`)
    const reason = report.results[0].details.reason
    assert.ok(
      reason.includes('absolute') || reason.includes('traversal'),
      `${uri}: unexpected reason ${reason}`,
    )
  }
  assert.equal(hashCalls, 0)
})

if (symlinksAvailable) {
  await checkAsync('a symlink escaping the workspace is rejected', async () => {
    let hashCalls = 0
    const report = await registry.validateAll(factOf([{
      type: 'source-code',
      uri: 'escape.txt',
      contentHash: sha256(OUTSIDE_SECRET),
    }]), defaultContext({
      hashFile: () => {
        hashCalls += 1
        return sha256(OUTSIDE_SECRET)
      },
    }))
    assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
    assert.equal(report.results[0].method, 'file-containment')
    assert.equal(report.results[0].details.reason, 'symlink escapes the workspace')
    assert.equal(hashCalls, 0)
  })

  await checkAsync('a symlink inside the workspace is allowed', async () => {
    const report = await registry.validateAll(factOf([{
      type: 'source-code',
      uri: 'alias.js',
      contentHash: codeHash,
    }]), defaultContext())
    assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  })
} else {
  skipCheck('symlink escape checks', 'symlink creation is not permitted on this platform')
}

await checkAsync('injected readFile supplies the verified bytes', async () => {
  let seenPath = null
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/code.js',
    contentHash: sha256(CODE_TWO),
  }]), defaultContext({
    readFile: (target) => {
      seenPath = target
      return CODE_TWO
    },
  }))
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(typeof seenPath, 'string')
  assert.ok(seenPath.endsWith('code.js'))
})

await checkAsync('injected hashFile receives the contained real path and is case-normalised', async () => {
  let seenPath = null
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/code.js',
    contentHash: codeHash,
  }]), defaultContext({
    hashFile: (target) => {
      seenPath = target
      return codeHash.toUpperCase()
    },
  }))
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(dirname(seenPath), realpathSync(join(workspace, 'lib')))
})

await checkAsync('a throwing hashFile is unknown', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'source-code',
    uri: 'lib/code.js',
    contentHash: codeHash,
  }]), defaultContext({ hashFile: () => { throw new Error('hash broke') } }))
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(report.results[0].details.reason.includes('could not hash file'))
})

check('commit-pinned refs are not claimed by the file validator', () => {
  const pinned = { type: 'source-code', uri: 'lib/code.js', commitSha: 'abc1234', contentHash: codeHash }
  assert.equal(createFileValidator().supports(factOf([pinned])), false)
  assert.equal(createGitValidator().supports(factOf([pinned])), true)
  assert.equal(createGitValidator().supports(factOf([{ type: 'git-diff', uri: 'lib/code.js' }])), false)
  assert.equal(createFileValidator().supports(factOf([{ type: 'config-value', uri: 'config/settings.json' }])), true)
  assert.equal(createFileValidator().supports(factOf([{ type: 'git-diff', uri: 'lib/code.js' }])), false)
})

await checkAsync('missing cwd keeps git and file evidence unknown', async () => {
  const report = await registry.validateAll(factOf([
    { type: 'git-diff', uri: 'lib/code.js', commitSha: 'abc1234' },
    { type: 'source-code', uri: 'lib/code.js', contentHash: codeHash },
  ]), { now: NOW })
  assert.equal(report.coverage.total, 2)
  assert.equal(report.coverage.unknown, 2)
  assert.equal(report.coverage.passed, 0)
  assert.ok(report.results.every((result) => result.status === 'unknown'))
  assert.ok(report.results.every((result) => result.details.reason.includes('no cwd')))
})

await checkAsync('an undefined context never throws', async () => {
  const sourceRef = factOf([{ type: 'source-code', uri: 'lib/code.js', contentHash: codeHash }])
  const results = await registry.validate(sourceRef, undefined)
  assert.equal(Array.isArray(results), true)
  assert.equal(results[0].status, 'unknown')
  const report = await registry.validateAll(sourceRef, undefined)
  assert.equal(report.results[0].status, 'unknown')
  assert.equal(report.checkedAt, NOW_ISO, 'the registry clock supplies checkedAt')
  assert.equal(report.allPassed, false)
})

// ---------------------------------------------------------------------------
// 4. Recorded test results and human confirmations
// ---------------------------------------------------------------------------
await checkAsync('recorded test-result pass, fail, absent and invalid', async () => {
  const passing = await registry.validateAll(factOf([{
    type: 'test-result',
    uri: 'node --test test/facts.mjs',
    result: 'pass',
  }]), defaultContext())
  assert.equal(passing.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(passing.results[0].validatorId, 'test-result')
  assert.equal(passing.results[0].method, 'recorded-test-result')
  assert.equal(passing.results[0].details.executed, false)
  assert.equal(passing.results[0].details.uri, 'node --test test/facts.mjs')

  const failing = await registry.validateAll(factOf([{ type: 'test-result', uri: 'node --test', result: 'fail' }]), defaultContext())
  assert.equal(failing.coverage.evidenceRefs[0].status, 'fail')
  assert.ok(failing.results[0].details.reason.includes('fail'))

  const absent = await registry.validateAll(factOf([{ type: 'test-result', uri: 'node --test' }]), defaultContext())
  assert.equal(absent.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(absent.results[0].details.reason.includes('no valid recorded test result'))

  const invalid = await registry.validateAll(factOf([{ type: 'test-result', uri: 'node --test', result: 'passed' }]), defaultContext())
  assert.equal(invalid.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(invalid.results[0].details.reason.includes('no valid recorded test result'))

  const unknown = await registry.validateAll(factOf([{ type: 'test-result', uri: 'node --test', result: 'unknown' }]), defaultContext())
  assert.equal(unknown.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(unknown.results[0].details.reason.includes('unknown'))
})

await checkAsync('test-result evidence never executes its uri', async () => {
  const marker = join(scratch, 'executed-by-validator.txt')
  const uri = `node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')"`
  const report = await registry.validateAll(factOf([{ type: 'test-result', uri, result: 'pass' }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(report.results[0].details.executed, false)
  assert.equal(existsSync(marker), false, 'the recorded command must not run')
})

await checkAsync('human confirmation requires a non-empty reference', async () => {
  const confirmed = await registry.validateAll(factOf([{
    type: 'user-confirmation',
    uri: 'user:confirmed',
  }]), defaultContext())
  assert.equal(confirmed.coverage.evidenceRefs[0].status, 'pass')
  assert.equal(confirmed.results[0].validatorId, 'human')
  assert.equal(confirmed.results[0].method, 'user-confirmation')
  assert.equal(confirmed.results[0].details.confirmedBy, 'user:confirmed')

  const empty = await registry.validateAll(factOf([{ type: 'user-confirmation', uri: '   ' }]), defaultContext())
  assert.equal(empty.coverage.evidenceRefs[0].status, 'unknown')
  assert.ok(empty.results[0].details.reason.includes('non-empty uri'))

  const missing = await registry.validateAll(factOf([{ type: 'user-confirmation' }]), defaultContext())
  assert.equal(missing.coverage.evidenceRefs[0].status, 'unknown')
})

// ---------------------------------------------------------------------------
// 5. Coverage and aggregate behaviour
// ---------------------------------------------------------------------------
const passingRefs = [
  { type: 'test-result', uri: 'node --test', result: 'pass' },
  { type: 'user-confirmation', uri: 'user:confirmed' },
  { type: 'source-code', uri: 'lib/code.js', contentHash: codeHash },
  { type: 'config-value', uri: 'config/settings.json', contentHash: configHash },
]

await checkAsync('mixed all-pass evidence reaches 100% coverage', async () => {
  const report = await registry.validateAll(factOf(passingRefs), defaultContext())
  assert.equal(report.coverage.total, 4)
  assert.equal(report.coverage.passed, 4)
  assert.equal(report.coverage.failed, 0)
  assert.equal(report.coverage.unknown, 0)
  assert.equal(report.coverage.percent, 100)
  assert.equal(report.allPassed, true)
  assert.equal(report.anyFailed, false)
  assert.deepEqual(report.unknowns, [])
  assert.deepEqual(report.unimplemented, [])
  assert.equal(report.results.length, 4)
  assert.deepEqual(report.results.map((result) => result.evidenceIndex), [0, 1, 2, 3])
  assert.deepEqual(report.results.map((result) => result.validatorId), ['test-result', 'human', 'file', 'file'])
  assert.deepEqual(report.results.map((result) => result.evidenceType), ['test-result', 'user-confirmation', 'source-code', 'config-value'])
})

await checkAsync('one failing or unknown ref blocks completion', async () => {
  const report = await registry.validateAll(factOf([
    { type: 'test-result', uri: 'node --test', result: 'pass' },
    { type: 'source-code', uri: 'config/settings.json', contentHash: sha256('different') },
    { type: 'source-code', uri: 'lib/code.js' },
    { type: 'runtime-trace', uri: 'trace:1' },
    { type: 'formal-proof', uri: 'proof:1' },
  ]), defaultContext())
  assert.deepEqual(
    [report.coverage.total, report.coverage.passed, report.coverage.failed, report.coverage.unknown, report.coverage.percent],
    [5, 1, 1, 3, 20],
  )
  assert.deepEqual(
    report.coverage.evidenceRefs.map((entry) => entry.status),
    ['pass', 'fail', 'unknown', 'unknown', 'unknown'],
  )
  assert.deepEqual(
    report.coverage.evidenceRefs.map((entry) => entry.validatorId),
    ['test-result', 'file', 'file', 'runtime-trace', 'formal-proof'],
  )
  assert.equal(report.allPassed, false)
  assert.equal(report.anyFailed, true)
  assert.equal(report.results.length, 5)
  assert.deepEqual(report.results.map((result) => result.evidenceIndex), [0, 1, 2, 3, 4])
  assert.deepEqual(report.unknowns.map((entry) => entry.index), [2, 3, 4])
  assert.deepEqual(report.unimplemented, [], 'every evidence type now has a default validator')
  // Missing artifact files are coverage gaps, not failures.
  assert.equal(report.results[3].details.reason, 'artifact file not found')
  assert.equal(report.results[4].details.reason, 'artifact file not found')
})

await checkAsync('every evidence type now has a default validator', async () => {
  const report = await registry.validateAll(factOf([
    { type: 'runtime-trace', uri: 'trace:1' },
    { type: 'formal-proof', uri: 'proof:1' },
  ]), defaultContext())
  assert.equal(report.coverage.total, 2)
  assert.equal(report.coverage.unknown, 2, 'missing artifacts are unknown, never pass')
  assert.equal(report.coverage.passed, 0)
  assert.equal(report.allPassed, false)
  assert.equal(report.anyFailed, false)
  assert.deepEqual(report.unimplemented, [])
  assert.deepEqual(report.results.map((result) => result.validatorId), ['runtime-trace', 'formal-proof'])
  assert.ok(report.results.every((result) => result.details.reason === 'artifact file not found'))
  assert.deepEqual(UNIMPLEMENTED_EVIDENCE_TYPES, [])
})

await checkAsync('a ref no validator supports is reported as unknown/no-validator', async () => {
  const report = await registry.validateAll(factOf([{
    type: 'git-diff',
    uri: 'lib/code.js',
  }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(report.results.length, 0)
  assert.equal(report.unimplemented[0].reason, 'no-validator')
  assert.equal(report.allPassed, false)
})

await checkAsync('an empty evidence list is 0% and not success', async () => {
  const fact = factOf([])
  const results = await registry.validate(fact, defaultContext())
  assert.deepEqual(results, [])
  const report = await registry.validateAll(fact, defaultContext())
  assert.deepEqual(
    [report.coverage.total, report.coverage.passed, report.coverage.unknown, report.coverage.percent],
    [0, 0, 0, 0],
  )
  assert.equal(report.allPassed, false, 'nothing verified must not read as success')
  assert.deepEqual(report.results, [])
  assert.deepEqual(report.unimplemented, [])
  // A malformed fact is treated the same way, not thrown.
  const malformed = await registry.validateAll(null, defaultContext())
  assert.equal(malformed.coverage.total, 0)
  assert.equal(malformed.allPassed, false)
})

function customRegistry(definitions) {
  return createValidatorRegistry({
    validators: definitions.map(([id, result]) => createValidator({
      id,
      supports: (candidate) => Array.isArray(candidate?.evidenceRefs)
        && candidate.evidenceRefs.some((ref) => ref?.type === 'source-code'),
      validate: () => result,
    })),
    clock: () => NOW,
  })
}

await checkAsync('pass plus unknown on one ref stays unknown', async () => {
  const report = await customRegistry([
    ['alpha', { status: 'pass', method: 'alpha-method' }],
    ['beta', { status: 'unknown', method: 'beta-method', details: { reason: 'flaky evidence' } }],
  ]).validateAll(factOf([{ type: 'source-code', uri: 'lib/code.js' }]), defaultContext())
  assert.equal(report.results.length, 2)
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  // Coverage counts evidence refs, not results: this ref is one unknown ref even
  // though one validator passed it.
  assert.equal(report.coverage.passed, 0)
  assert.equal(report.coverage.unknown, 1)
  assert.equal(report.unknowns[0].validatorId, 'beta')
  assert.equal(report.unknowns[0].reason, 'flaky evidence')
  assert.equal(report.allPassed, false)
  assert.equal(report.anyFailed, false)
})

await checkAsync('pass plus fail on one ref stays fail', async () => {
  const report = await customRegistry([
    ['alpha', { status: 'pass', method: 'alpha-method' }],
    ['beta', { status: 'fail', method: 'beta-method', details: { reason: 'contradicted' } }],
  ]).validateAll(factOf([{ type: 'source-code', uri: 'lib/code.js' }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'fail')
  assert.equal(report.coverage.failed, 1)
  assert.equal(report.coverage.passed, 0)
  assert.equal(report.anyFailed, true)
  assert.equal(report.allPassed, false)
})

await checkAsync('broken validators cannot throw or spoof identity', async () => {
  const supportSource = (candidate) => Array.isArray(candidate?.evidenceRefs)
    && candidate.evidenceRefs.some((ref) => ref?.type === 'source-code')
  const broken = createValidatorRegistry({
    validators: [
      createValidator({
        id: 'aaa-throw',
        supports: supportSource,
        validate: () => { throw new Error('boom') },
      }),
      createValidator({
        id: 'bbb-garbage',
        supports: supportSource,
        validate: () => ({ status: 'bogus', validatorId: 'git', checkedAt: 'not-a-date', details: 'oops' }),
      }),
      createValidator({
        id: 'ccc-spoof',
        supports: supportSource,
        validate: () => ({ status: 'pass', validatorId: 'git', method: 'fake', checkedAt: NOW_ISO }),
      }),
    ],
    clock: () => NOW,
  })
  const report = await broken.validateAll(factOf([{ type: 'source-code', uri: 'lib/code.js' }]), defaultContext())
  assert.equal(report.coverage.evidenceRefs[0].status, 'unknown')
  assert.equal(report.results.length, 3)
  const byId = new Map(report.results.map((result) => [result.validatorId, result]))
  assert.equal(byId.get('aaa-throw').status, 'unknown')
  assert.ok(byId.get('aaa-throw').details.reason.includes('validator threw: boom'))
  assert.equal(byId.get('bbb-garbage').status, 'unknown')
  assert.ok(byId.get('bbb-garbage').details.reason.includes('invalid validation status'))
  assert.equal(byId.get('ccc-spoof').status, 'pass')
  assert.equal(byId.get('ccc-spoof').validatorId, 'ccc-spoof', 'the registry stamps the registered id')
  assert.equal(byId.has('git'), false, 'a validator cannot claim another validator identity')
  assert.ok(report.results.every((result) => result.checkedAt === NOW_ISO))
})

await checkAsync('checkedAt falls back to the registry clock', async () => {
  const report = await customRegistry([
    ['alpha', { status: 'pass', method: 'alpha-method' }],
  ]).validateAll(factOf([{ type: 'source-code', uri: 'lib/code.js' }]), { cwd: workspace })
  assert.equal(report.results[0].checkedAt, NOW_ISO)
  assert.equal(report.checkedAt, NOW_ISO)
})

await checkAsync('validation order is deterministic', async () => {
  const ordered = customRegistry([
    ['zeta', { status: 'pass', method: 'zeta-method' }],
    ['alpha', { status: 'pass', method: 'alpha-method' }],
  ])
  const fact = factOf([{ type: 'source-code', uri: 'lib/code.js' }])
  const first = await ordered.validateAll(fact, defaultContext())
  const second = await ordered.validateAll(fact, defaultContext())
  assert.deepEqual(first.results.map((result) => result.validatorId), ['alpha', 'zeta'])
  assert.deepEqual(second, first)
})

await checkAsync('validate and validateAll agree on result count', async () => {
  const fact = factOf(passingRefs)
  const results = await registry.validate(fact, defaultContext())
  const report = await registry.validateAll(fact, defaultContext())
  assert.equal(results.length, report.results.length)
  assert.deepEqual(report.results, results)
})

await checkAsync('reports are JSON-safe and detached copies', async () => {
  const report = await registry.validateAll(factOf(passingRefs), defaultContext())
  const roundTrip = JSON.parse(JSON.stringify(report))
  assert.deepEqual(roundTrip, report)
  assert.notEqual(report.results[0], report.byEvidence[0].results[0])
  report.results[0].details = { mutated: true }
  assert.deepEqual(report.byEvidence[0].results[0].details.executed, false)
})

await checkAsync('report shape matches the Fact Registry promotion gate contract', async () => {
  // lib/facts/registry.promote() consumes `validateAll()` as {coverage, results}
  // without importing this module. Pin the fields it maps: per-ref index/status,
  // a decisive detail object for readable reasoning, and validator ids.
  const report = await registry.validateAll(factOf([
    { type: 'test-result', uri: 'node --test', result: 'pass' },
    { type: 'source-code', uri: 'config/settings.json', contentHash: sha256('nope') },
    { type: 'git-diff', uri: 'config/settings.json' },
  ]), defaultContext())
  const rows = report.coverage.evidenceRefs
  assert.equal(rows.length, 3)
  for (const row of rows) {
    assert.equal(Number.isInteger(row.index), true)
    assert.ok(['pass', 'fail', 'unknown'].includes(row.status))
    assert.equal(typeof row.type, 'string')
  }
  assert.equal(rows.find((row) => row.status === 'fail').details.reason, 'content hash mismatch')
  assert.equal(rows.find((row) => row.index === 2).status, 'unknown')
  assert.equal(rows.find((row) => row.index === 2).details, undefined, 'a ref no validator supports has no decisive result')
  assert.deepEqual(
    [...new Set(report.results.map((result) => result.validatorId))].sort(),
    ['file', 'test-result'],
  )
  assert.equal(Array.isArray(report.unknowns), true)
  assert.equal(typeof report.coverage.percent, 'number')
})

check('coverageGaps reports the honest matrix', () => {
  assert.deepEqual(UNIMPLEMENTED_EVIDENCE_TYPES, [], 'every evidence type is implemented since v0.36')
  const gaps = coverageGaps()
  assert.equal(gaps.schema, 'dsh-hindsight-tuner/validator-coverage@1')
  assert.deepEqual(gaps.evidenceTypes, [
    'git-diff',
    'test-result',
    'source-code',
    'runtime-trace',
    'user-confirmation',
    'formal-proof',
    'config-value',
  ])
  assert.deepEqual(gaps.unimplemented, [])
  const configGap = gaps.implemented.find((entry) => entry.type === 'config-value')
  assert.deepEqual(configGap.validatorIds, ['file'])
  assert.ok(configGap.note.includes('FileValidator'))
  const runtimeGap = gaps.implemented.find((entry) => entry.type === 'runtime-trace')
  assert.deepEqual(runtimeGap.validatorIds, ['runtime-trace'])
  assert.ok(runtimeGap.note.includes('claim-bound'))
  const proofGap = gaps.implemented.find((entry) => entry.type === 'formal-proof')
  assert.deepEqual(proofGap.validatorIds, ['formal-proof'])
  assert.ok(proofGap.note.includes('never machine-checked'))
  assert.equal(gaps.implemented.length, 7)
  const notes = gaps.notes.join('\n')
  assert.ok(notes.includes('recorded-only'))
  assert.ok(notes.includes('atomic-fact'))
  assert.ok(notes.includes('without a commitSha'))
  assert.ok(notes.includes('claim binding'))
  assert.notEqual(coverageGaps(), gaps, 'each call returns a fresh report')
  assert.deepEqual(DEFAULT_VALIDATOR_IDS, Object.values(VALIDATOR_IDS).slice().sort())
  assert.deepEqual([...DEFAULT_VALIDATOR_IDS], ['file', 'formal-proof', 'git', 'human', 'runtime-trace', 'test-result'])
  assert.deepEqual(createDefaultValidatorRegistry().list().map((validator) => validator.id), [...DEFAULT_VALIDATOR_IDS])
})

console.log(`validators: ${passed} checks passed${skipped ? `, ${skipped} skipped` : ''}`)

#!/usr/bin/env node
/**
 * Branch-aware fact validity regression test (v0.33.0).
 *
 * The failure this pins: `evaluateValidity()` checked commit ancestry, changed
 * paths, workspace hashes and expiry, but ignored `fact.scope.branch` even
 * though the model stores it. A fact verified on `feature/x` therefore looked
 * current on `main` (and vice versa), and a branch-scoped fact could be reported
 * `invalidated` simply because the working tree it was being judged against was
 * a different branch's.
 *
 * What this covers:
 * - `resolveGitBranchFs(cwd)`: real checkout name, subdirectory lookup, detached
 *   HEAD -> null, unborn branch name, non-repository/absent/invalid input ->
 *   null, never throws, no spawn and no writes.
 * - Injected branch ({ branch: 'feature/x' | (cwd) => ... }): matching branch
 *   leaves the existing validity answer untouched; a mismatch is `unknown` (not
 *   `valid`, not `invalidated`) with a claim-free `scope-branch-mismatch (...)`.
 * - Branch unavailable (detached/non-repo/injected null): only branch-scoped
 *   facts become `unknown`; unscoped facts keep their exact pre-v0.33 semantics.
 * - Precedence: `expiresAt` and terminal `invalidated`/`superseded` statuses are
 *   branch-independent and keep winning.
 * - Additive `report.branch`, deterministic repeated reports, and no fact
 *   mutation/status writes (validity stays read-only).
 *
 * Evidence is content-hash-only (`config-value`) so these checks need no Git
 * except where explicitly probing the branch; the workspace is a scratch
 * mkdtemp directory. Git-dependent checks skip gracefully when git is absent.
 * Zero dependencies. Run: `node test/fact-branch.mjs`.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveGitBranchFs } from '../lib/git-fs.js'
import { evaluateFactValidity, evaluateValidity } from '../lib/facts/invalidation.js'
import { createFactRecord, factIdFor, normalizeFactInput } from '../lib/facts/model.js'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-branch-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const FIXED_NOW = Date.parse('2026-01-01T12:00:00.000Z')
const FIXED_ISO = new Date(FIXED_NOW).toISOString()
const ARCH_CONTENT = '# Architecture\n\nThe registry is append-only.\n'
const FEATURE_BRANCH = 'feature/x'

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

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

// ---------------------------------------------------------------------------
// Fixtures: one plain workspace (injected-branch tests) + one real Git repo
// ---------------------------------------------------------------------------
const workspace = join(scratch, 'workspace')
mkdirSync(join(workspace, 'docs'), { recursive: true })
writeFileSync(join(workspace, 'docs', 'architecture.md'), ARCH_CONTENT)

const repo = join(scratch, 'repo')
mkdirSync(join(repo, 'docs'), { recursive: true })
writeFileSync(join(repo, 'docs', 'architecture.md'), ARCH_CONTENT)
mkdirSync(join(scratch, 'not-a-repo'), { recursive: true })

let gitAvailable = true
let mainBranch = null
try {
  execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true })
} catch {
  gitAvailable = false
}

function gitEnvironment() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key]
  return env
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    env: gitEnvironment(),
  }).trim()
}

if (gitAvailable) {
  try {
    git(repo, ['init', '-q'])
    git(repo, ['config', 'user.name', 'Fact Branch Test'])
    git(repo, ['config', 'user.email', 'fact-branch@example.invalid'])
    git(repo, ['config', 'core.autocrlf', 'false'])
    git(repo, ['config', 'commit.gpgsign', 'false'])
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'base commit'])
    mainBranch = git(repo, ['symbolic-ref', '--short', 'HEAD'])
    if (mainBranch === FEATURE_BRANCH) throw new Error('fixture default branch collided with feature branch name')
    git(repo, ['checkout', '-q', '-b', FEATURE_BRANCH])
    writeFileSync(join(repo, 'feature.txt'), 'feature work\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'feature commit'])
  } catch (error) {
    gitAvailable = false
    mainBranch = null
    console.log(`note: git fixture setup failed, git checks will be skipped: ${String(error.message).split('\n')[0]}`)
  }
}
if (!gitAvailable) console.log('skip git branch probe checks (git is not available in this environment)')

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

async function maybeGit(name, body) {
  if (!gitAvailable) {
    skipped += 1
    console.log(`skip ${name} (git not available)`)
    return
  }
  await checkAsync(name, body)
}

// ---------------------------------------------------------------------------
// Fact helpers
// ---------------------------------------------------------------------------
const ARCH_HASH = sha256(ARCH_CONTENT)

/** Hash-only evidence: filesystem-checkable, no Git needed. */
function evidence(overrides = {}) {
  return [{ type: 'config-value', uri: 'docs/architecture.md', contentHash: ARCH_HASH, ...overrides }]
}

function makeFact({ branch, evidenceRefs = evidence(), status, validity, type = 'architecture-fact', claim = 'The registry is append-only' }) {
  const input = normalizeFactInput({
    type,
    claim,
    scope: { projectId: 'branch-project', ...(branch === undefined ? {} : { branch }) },
    evidenceRefs,
    ...(validity === undefined ? {} : { validity }),
  })
  const record = createFactRecord(input, { factId: factIdFor(input), now: FIXED_ISO })
  if (typeof status === 'string') record.status = status
  return record
}

/** Context for deterministic injected-branch checks (no HEAD probe, fixed clock). */
function context(branch, extra = {}) {
  return { cwd: workspace, headSha: null, branch, now: FIXED_NOW, ...extra }
}

// ---------------------------------------------------------------------------
// 1. resolveGitBranchFs
// ---------------------------------------------------------------------------
await maybeGit('resolveGitBranchFs reports the checked-out branch, including from a subdirectory', async () => {
  assert.equal(resolveGitBranchFs(repo), FEATURE_BRANCH)
  mkdirSync(join(repo, 'nested', 'deeper'), { recursive: true })
  assert.equal(resolveGitBranchFs(join(repo, 'nested', 'deeper')), FEATURE_BRANCH)
  git(repo, ['checkout', '-q', mainBranch])
  try {
    assert.equal(resolveGitBranchFs(repo), mainBranch)
  } finally {
    git(repo, ['checkout', '-q', FEATURE_BRANCH])
  }
})

await maybeGit('resolveGitBranchFs returns null for detached HEAD, non-repositories and bad input', async () => {
  git(repo, ['checkout', '-q', '--detach'])
  try {
    assert.equal(resolveGitBranchFs(repo), null, 'detached HEAD has no branch')
  } finally {
    git(repo, ['checkout', '-q', FEATURE_BRANCH])
  }
  assert.equal(resolveGitBranchFs(join(scratch, 'not-a-repo')), null)
  assert.equal(resolveGitBranchFs(join(scratch, 'does-not-exist')), null)
  assert.equal(resolveGitBranchFs(42), null, 'an invalid cwd must not throw')
  assert.equal(resolveGitBranchFs(null), null)
})

await maybeGit('resolveGitBranchFs reports an unborn branch name', async () => {
  const unborn = join(scratch, 'unborn')
  mkdirSync(unborn)
  git(unborn, ['init', '-q'])
  const symbolic = git(unborn, ['symbolic-ref', '--short', 'HEAD'])
  assert.ok(symbolic.length > 0)
  assert.equal(resolveGitBranchFs(unborn), symbolic)
})

// ---------------------------------------------------------------------------
// 2. Injected branch: matching, mismatching, unavailable
// ---------------------------------------------------------------------------
check('a matching scope.branch leaves the fact valid', () => {
  const fact = makeFact({ branch: FEATURE_BRANCH })
  const report = evaluateValidity([fact], context(FEATURE_BRANCH))
  assert.equal(report.results[0].status, 'valid')
  assert.equal(report.results[0].checked, true)
  assert.deepEqual(report.results[0].reasons, [])
  assert.equal(report.branch, FEATURE_BRANCH)
  // Single-fact helper behaves identically.
  const single = evaluateFactValidity(fact, context(FEATURE_BRANCH))
  assert.equal(single.status, 'valid')
})

check('a scope.branch mismatch is unknown with a claim-free reason', () => {
  const claim = 'Secret claim text that must never leak into validity reasons'
  const fact = makeFact({ branch: FEATURE_BRANCH, claim })
  const report = evaluateValidity([fact], context(mainBranch ?? 'main'))
  const result = report.results[0]
  assert.equal(result.status, 'unknown', 'off-branch must not be valid')
  assert.notEqual(result.status, 'invalidated', 'a branch switch is not a refutation')
  assert.equal(result.checked, true)
  assert.equal(result.reasons[0], `scope-branch-mismatch (scoped to ${FEATURE_BRANCH})`)
  assert.ok(!JSON.stringify(result.reasons).includes(claim), 'reasons are claim-free')
  assert.deepEqual(report.counts, { total: 1, valid: 0, invalidated: 0, expired: 0, unknown: 1 })
  assert.equal(report.branch, mainBranch ?? 'main')
})

check('a mismatch stays unknown even when the evidence itself would invalidate', () => {
  const fact = makeFact({
    branch: FEATURE_BRANCH,
    evidenceRefs: evidence({ contentHash: '0'.repeat(64) }),
  })
  const report = evaluateValidity([fact], context('main'))
  const result = report.results[0]
  assert.equal(result.status, 'unknown', 'branch scope is a precondition: not invalidated either')
  assert.equal(result.reasons[0], `scope-branch-mismatch (scoped to ${FEATURE_BRANCH})`)
  assert.ok(result.reasons.some((reason) => /content hash mismatch/.test(reason)), 'evidence detail is retained for diagnosis')
})

check('facts without scope.branch keep their exact existing semantics', () => {
  const validFact = makeFact({})
  const invalidFact = makeFact({ evidenceRefs: evidence({ contentHash: '0'.repeat(64) }) })
  const report = evaluateValidity([validFact, invalidFact], context('some-other-branch'))
  const byStatus = report.results.map((result) => result.status).sort()
  assert.deepEqual(byStatus, ['invalidated', 'valid'])
  for (const result of report.results) {
    assert.ok(!result.reasons.some((reason) => /scope-branch|git branch unavailable/.test(reason)))
  }
})

check('branch unavailable makes only branch-scoped facts unknown', () => {
  const scoped = makeFact({ branch: FEATURE_BRANCH, claim: 'Branch-scoped claim for unavailable-probe check' })
  const unscoped = makeFact({ claim: 'Unscoped claim for unavailable-probe check' })
  const report = evaluateValidity([scoped, unscoped], context(null))
  const byId = new Map(report.results.map((result) => [result.factId, result]))
  assert.equal(byId.get(scoped.factId).status, 'unknown')
  assert.equal(byId.get(scoped.factId).checked, true)
  assert.ok(byId.get(scoped.factId).reasons[0].startsWith('git branch unavailable'))
  assert.equal(byId.get(unscoped.factId).status, 'valid', 'unscoped facts are unaffected by an unknown branch')
  assert.equal(report.branch, null)
  assert.deepEqual(report.counts, { total: 2, valid: 1, invalidated: 0, expired: 0, unknown: 1 })
})

await maybeGit('a real detached HEAD/injected default probe is unavailable for scoped facts only', async () => {
  git(repo, ['checkout', '-q', '--detach'])
  try {
    const scoped = makeFact({ branch: mainBranch, claim: 'Detached-HEAD scoped claim' })
    const unscoped = makeFact({ claim: 'Detached-HEAD unscoped claim' })
    const report = evaluateValidity([scoped, unscoped], { cwd: repo, headSha: null, now: FIXED_NOW })
    const byId = new Map(report.results.map((result) => [result.factId, result]))
    assert.equal(report.branch, null)
    assert.equal(byId.get(scoped.factId).status, 'unknown')
    assert.ok(byId.get(scoped.factId).reasons[0].startsWith('git branch unavailable'))
    assert.equal(byId.get(unscoped.factId).status, 'valid')
  } finally {
    git(repo, ['checkout', '-q', FEATURE_BRANCH])
  }
})

// ---------------------------------------------------------------------------
// 3. Default probe against a real checkout
// ---------------------------------------------------------------------------
await maybeGit('the default probe judges branch scope against the real checkout', async () => {
  git(repo, ['checkout', '-q', mainBranch])
  try {
    const onMain = makeFact({ branch: mainBranch, claim: 'On-main-branch claim' })
    const offMain = makeFact({ branch: FEATURE_BRANCH, claim: 'Off-main-branch claim' })
    const report = evaluateValidity([onMain, offMain], { cwd: repo, headSha: null, now: FIXED_NOW })
    assert.equal(report.branch, mainBranch)
    const byId = new Map(report.results.map((result) => [result.factId, result]))
    assert.equal(byId.get(onMain.factId).status, 'valid')
    assert.equal(byId.get(offMain.factId).status, 'unknown')
  } finally {
    git(repo, ['checkout', '-q', FEATURE_BRANCH])
  }

  const onFeature = makeFact({ branch: FEATURE_BRANCH })
  const featureReport = evaluateValidity([onFeature], { cwd: repo, headSha: null, now: FIXED_NOW })
  assert.equal(featureReport.branch, FEATURE_BRANCH)
  assert.equal(featureReport.results[0].status, 'valid')
})

// ---------------------------------------------------------------------------
// 4. Precedence, determinism, additive report, no writes
// ---------------------------------------------------------------------------
check('expiry and terminal history keep precedence over branch scope', () => {
  const expired = makeFact({ branch: FEATURE_BRANCH, validity: { expiresAt: FIXED_NOW - 60_000 } })
  const expiredReport = evaluateValidity([expired], context('main'))
  assert.equal(expiredReport.results[0].status, 'expired', 'time passed regardless of branch')

  const terminal = makeFact({ branch: FEATURE_BRANCH, status: 'invalidated' })
  const terminalReport = evaluateValidity([terminal], context('main'))
  assert.equal(terminalReport.results[0].status, 'invalidated')
  assert.equal(terminalReport.results[0].skipped, true)
})

check('evaluateValidity is read-only: no fact status or revision writes', () => {
  const scoped = makeFact({ branch: FEATURE_BRANCH })
  const unscoped = makeFact({})
  const facts = [scoped, unscoped]
  const snapshot = JSON.stringify(facts)
  const report = evaluateValidity(facts, context('main'))
  assert.equal(JSON.stringify(facts), snapshot, 'validity evaluation mutated the fact records')
  assert.equal(report.results.length, 2)
  evaluateFactValidity(scoped, context('main'))
  assert.equal(JSON.stringify(facts), snapshot)
  assert.equal(scoped.status, 'candidate')
  assert.equal(scoped.revision, 1)
})

check('reports are deterministic and the branch field is additive', () => {
  const scoped = makeFact({ branch: FEATURE_BRANCH })
  const unscoped = makeFact({})
  const facts = [scoped, unscoped]
  const first = evaluateValidity(facts, context('main'))
  const second = evaluateValidity(facts, context('main'))
  assert.deepEqual(second, first)
  assert.deepEqual(Object.keys(first).sort(), [
    'branch',
    'checkedAt',
    'counts',
    'coverage',
    'cwd',
    'gitAvailable',
    'headSha',
    'repoRoot',
    'results',
  ])
  assert.equal(first.checkedAt, FIXED_ISO)
  assert.equal(first.cwd, workspace)
  assert.equal(first.headSha, null)
  assert.equal(first.gitAvailable, null, 'HEAD was never probed: hash-only evidence needs no Git history')
  assert.deepEqual(first.counts, { total: 2, valid: 1, invalidated: 0, expired: 0, unknown: 1 })
  assert.equal(first.coverage.checkedFacts, 2)
  assert.equal(typeof first.branch, 'string')
})

check('branch injection is called once per evaluation and receives cwd', () => {
  const calls = []
  const scopedA = makeFact({ branch: FEATURE_BRANCH })
  const scopedB = makeFact({ branch: FEATURE_BRANCH, claim: 'A second scoped claim' })
  const unscoped = makeFact({})
  const report = evaluateValidity([scopedA, scopedB, unscoped], context(undefined, {
    branch: (cwd) => {
      calls.push(cwd)
      return FEATURE_BRANCH
    },
  }))
  assert.equal(calls.length, 1, 'the branch probe is memoized for the whole batch')
  assert.equal(calls[0], workspace)
  assert.equal(report.results.filter((result) => result.status === 'valid').length, 3)
  assert.equal(report.branch, FEATURE_BRANCH)

  // A throwing probe is "unavailable", never an exception.
  const throwing = evaluateValidity([
    makeFact({ branch: FEATURE_BRANCH, claim: 'Throwing-probe scoped claim' }),
    makeFact({ claim: 'Throwing-probe unscoped claim' }),
  ], context(undefined, {
    branch: () => {
      throw new Error('branch probe exploded')
    },
  }))
  assert.equal(throwing.branch, null)
  const byId = new Map(throwing.results.map((result) => [result.factId, result]))
  assert.equal(byId.size, 2)
  assert.ok([...byId.values()].some((result) => result.status === 'unknown' && result.reasons[0].startsWith('git branch unavailable')))
  assert.ok([...byId.values()].some((result) => result.status === 'valid'))
})

check('scope.branch is trimmed and compared case-sensitively', () => {
  const messy = makeFact({ branch: FEATURE_BRANCH })
  messy.scope = { ...messy.scope, branch: ` ${FEATURE_BRANCH} ` }
  const trimmed = evaluateValidity([messy], context(' feature/x '))
  assert.equal(trimmed.results[0].status, 'valid', 'both sides are trimmed before comparison')

  const upper = makeFact({ branch: 'Feature/x' })
  const cased = evaluateValidity([upper], context(FEATURE_BRANCH))
  assert.equal(cased.results[0].status, 'unknown', 'Git branch names are case-sensitive')
  assert.ok(cased.results[0].reasons[0].includes('scoped to Feature/x'))
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\nfact-branch: ${checks} checks passed${skipped > 0 ? `, ${skipped} skipped` : ''}`)

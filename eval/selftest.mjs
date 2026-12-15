#!/usr/bin/env node
/**
 * Offline selftest for the eval infrastructure.
 *
 * Uses only Node builtins and local fixtures: a throwaway git repository, a
 * local node:http fake Hindsight bank, and synthetic rows. No network, no real
 * agents, deterministic, and designed to finish in a few seconds.
 *
 * Run: node eval/selftest.mjs
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BankError,
  FINGERPRINT_FORMAT,
  assertFrozen,
  canonicalJson,
  captureFingerprint,
  fingerprintOf,
  fingerprintStats,
  fingerprintTree,
  probeCapabilities,
  readFingerprint,
  resolveBank,
  uniqueBankId,
  verifyFingerprint,
  writeFingerprint,
} from './bank.mjs'
import {
  DEFAULT_ARMS as HARNESS_DEFAULT_ARMS,
  evaluate,
  formatReport,
  parsePrimary,
  writeReport,
} from './harness.mjs'
import {
  ZERO_PRICES,
  assertComplete,
  costOfRow,
  formatMemoryValue,
  formatStatsReport,
  generalizationCheck,
  memoryGate,
  memoryValue,
  mulberry32,
  pairedComparison,
  summarizeArm,
} from './stats.mjs'
import { HINT_SEPARATOR, hintedPrompt } from './agents/claude-hint.mjs'
import { resolveChatEndpoint, runOpenAiCompatibleAgent } from './agents/openai-compatible.mjs'
import {
  DEFAULT_JUDGE_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_PASS_SCORE,
  createHttpJudge,
  normalizeRubric,
  parseJudgeReply,
  resolveJudgeEndpoint,
  scoreRubric,
  summarizeRubric,
} from './rubric.mjs'
import { flushJournal } from '../lib/log.js'
import {
  WorktreeError,
  baseShaOf,
  createWorktree,
  disposeWorktree,
  repoRootOf,
  resetWorktree,
  verifyWorktree,
  withWorktree,
} from './worktree.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const AB_FILE = join(HERE, 'ab.mjs')
const {
  parseArgs,
  readTasks,
  expandEnvVars,
  readPrices,
  resolveArms,
  parseUsage,
  resolveAgentPreset,
  splitCommand,
  normalizeCheck,
  createRunner,
  pinExperimentConfig,
  verifyPinnedConfig,
  readPluginVersion,
} = await import('./ab.mjs')
import { armUsesMemory, assertNoLeakage, auditTaskLeakage, gitIsAncestor } from './leak.mjs'
import { TUNER_ENV_KEYS, normalizeConfig, parseTierEnv } from '../index.js'
import { validateSettings } from '../lib/validate.js'

// ---------------------------------------------------------------------------
// Tiny assertion / reporting helpers
// ---------------------------------------------------------------------------

const results = []

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail ?? null })
}

function check(name, fn) {
  try {
    const value = fn()
    if (value === false) throw new Error('check returned false')
    if (value && typeof value.then === 'function') {
      throw new Error('check() received a promise; use checkAsync()')
    }
    record(name, true)
  } catch (error) {
    record(name, false, describeError(error))
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    record(name, true)
  } catch (error) {
    record(name, false, describeError(error))
  }
}

function describeError(error) {
  if (!error) return 'unknown error'
  const text = error.stack || error.message || String(error)
  return String(text).split('\n').slice(0, 4).join(' | ')
}

function ok(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${formatValue(expected)}, got ${formatValue(actual)}`)
  }
}

/**
 * Compare paths by their canonical spelling. `git rev-parse --show-toplevel`
 * returns the real path of the working tree, which differs from the raw fixture
 * path wherever the temp directory is a symlink (`/var` → `/private/var` on
 * macOS) or uses an 8.3 short name (`RUNNER~1` → `runneradmin` on Windows CI).
 * Both spellings are the same directory, so the comparison must not depend on
 * which one the caller typed.
 *
 * The path itself may no longer exist by the time a report is compared (a run
 * removes its worktrees), so canonicalize the deepest existing ancestor and
 * re-append the rest.
 */
function canonicalPath(value) {
  const absolute = resolve(value)
  const suffix = []
  let current = absolute
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = realpathSync.native(current)
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return absolute
      suffix.push(basename(current))
      current = parent
    }
  }
  return absolute
}

function equalPath(actual, expected, label) {
  equal(canonicalPath(actual), canonicalPath(expected), label)
}

function deepEqual(actual, expected, label) {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) throw new Error(`${label}: expected ${right}, got ${left}`)
}

function includes(haystack, needle, label) {
  if (!String(haystack).includes(needle)) {
    throw new Error(`${label}: expected output to contain ${JSON.stringify(needle)}`)
  }
}

function approx(actual, expected, tolerance, label) {
  if (typeof actual !== 'number' || Math.abs(actual - expected) > tolerance) {
    throw new Error(`${label}: expected ~${expected} (±${tolerance}), got ${formatValue(actual)}`)
  }
}

function matches(text, pattern, label) {
  if (!pattern.test(String(text))) {
    throw new Error(`${label}: output does not match ${pattern}`)
  }
}

function throws(fn, pattern, label) {
  let error = null
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  if (!error) throw new Error(`${label}: expected an error`)
  if (pattern && !String(error.message).includes(pattern)) {
    throw new Error(`${label}: expected message containing ${JSON.stringify(pattern)}, got ${JSON.stringify(error.message)}`)
  }
  return error
}

async function throwsAsync(fn, pattern, label) {
  let error = null
  try {
    await fn()
  } catch (caught) {
    error = caught
  }
  if (!error) throw new Error(`${label}: expected an error`)
  if (pattern && !String(error.message).includes(pattern)) {
    throw new Error(`${label}: expected message containing ${JSON.stringify(pattern)}, got ${JSON.stringify(error.message)}`)
  }
  return error
}

function formatValue(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** Read a worktree file with line endings normalized (Windows checkout safety). */
function readText(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
}

function makeGitRepo(dir) {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'eval-selftest@example.invalid'])
  git(dir, ['config', 'user.name', 'Eval Selftest'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(dir, 'tracked.txt'), 'one\n', 'utf8')
  git(dir, ['add', 'tracked.txt'])
  git(dir, ['commit', '-q', '-m', 'first', '--no-gpg-sign'])
  writeFileSync(join(dir, 'second.txt'), 'two\n', 'utf8')
  git(dir, ['add', 'second.txt'])
  git(dir, ['commit', '-q', '-m', 'second', '--no-gpg-sign'])
  writeFileSync(join(dir, 'tracked.txt'), 'three\n', 'utf8')
  git(dir, ['add', 'tracked.txt'])
  git(dir, ['commit', '-q', '-m', 'third', '--no-gpg-sign'])
  return {
    head: git(dir, ['rev-parse', 'HEAD']).trim(),
    previous: git(dir, ['rev-parse', 'HEAD~1']).trim(),
    first: git(dir, ['rev-parse', 'HEAD~2']).trim(),
  }
}

function gitWorktreeCount(repo) {
  const output = git(repo, ['worktree', 'list', '--porcelain'])
  return output.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length
}

/**
 * Start a local fake Hindsight bank. Serves the modern pages/tree, the legacy
 * alias, and stats; records every request so tests can assert paths and auth.
 */
async function startFakeBank({ bank, legacyOnly = false, stats, capabilities = null } = {}) {
  const state = {
    bank,
    legacyOnly,
    capabilities,
    tree: {
      roots: [
        {
          id: 'root-1',
          kind: 'folder',
          name: 'Selftest Root',
          parent_id: null,
          mental_model_id: null,
          managed: false,
          description: 'fake bank root',
        },
      ],
    },
    stats: stats ?? {
      bank_id: bank,
      total_nodes: 3,
      total_links: 1,
      total_documents: 2,
      nodes_by_fact_type: { fact: 3 },
      links_by_link_type: { semantic: 1 },
      pending_operations: 0,
      failed_operations: 0,
      operations_by_status: {},
      last_consolidated_at: '2026-01-01T00:00:00Z',
    },
    requests: [],
  }
  const server = createServer((request, response) => {
    const respond = (status, body) => {
      const payload = JSON.stringify(body)
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.setHeader('content-length', Buffer.byteLength(payload))
      response.end(payload)
    }
    try {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      state.requests.push({ pathname, authorization: request.headers.authorization ?? null })
      if (pathname === '/health' && state.capabilities) {
        respond(200, { status: 'ok', version: '1.2.0', ...state.capabilities })
        return
      }
      const encodedBank = encodeURIComponent(state.bank)
      const bankPrefix = `/v1/default/banks/${encodedBank}/`
      if (!pathname.startsWith(bankPrefix)) {
        respond(404, { error: 'unknown bank' })
        return
      }
      if (pathname === `${bankPrefix}pages/tree`) {
        if (state.legacyOnly) respond(404, { error: 'no modern pages route' })
        else respond(200, state.tree)
        return
      }
      if (pathname === `${bankPrefix}knowledge-base/tree`) {
        respond(200, state.tree)
        return
      }
      if (pathname === `${bankPrefix}stats`) {
        respond(200, state.stats)
        return
      }
      respond(404, { error: 'unknown route' })
    } catch (error) {
      respond(500, { error: error && error.message ? error.message : String(error) })
    }
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  const apiUrl = `http://127.0.0.1:${address.port}`
  return {
    state,
    apiUrl,
    close() {
      return new Promise((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()))
      })
    },
  }
}

function makeRow(overrides = {}) {
  return {
    taskId: 't1',
    arm: 'A',
    repeat: 0,
    attempt: 1,
    passed: false,
    tokens: null,
    usage: null,
    durationMs: null,
    cost: null,
    failureSignature: null,
    error: null,
    ...overrides,
  }
}

// Rows for a complete experiment: t1 passes on attempt 1, t2 exhausts its
// attempts with timeout rows (a legitimate failure, not a completeness issue).
function completeRows({ tasks, arms, repeats }) {
  const rows = []
  for (const task of tasks) {
    for (const arm of arms) {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        if (task.id === 't1') {
          rows.push(
            makeRow({
              taskId: task.id,
              arm,
              repeat,
              attempt: 1,
              passed: true,
              tokens: 10,
              durationMs: 5,
            }),
          )
        } else {
          for (let attempt = 1; attempt <= task.maxAttempts; attempt += 1) {
            rows.push(
              makeRow({
                taskId: task.id,
                arm,
                repeat,
                attempt,
                passed: false,
                tokens: 10,
                durationMs: 7,
                failureSignature: 'timeout',
                error: 'timed out',
              }),
            )
          }
        }
      }
    }
  }
  return rows
}

/** Paired rows for cost/attempts/success comparisons (one repeat per task). */
function pairedRows({ arm, tasks, cost, attempts = 1, solved = true }) {
  const rows = []
  for (const taskId of tasks) {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      rows.push(
        makeRow({
          taskId,
          arm,
          repeat: 0,
          attempt,
          passed: solved && attempt === attempts,
          tokens: cost,
          cost,
          durationMs: 10,
          failureSignature: solved ? null : 'check-failed',
          error: solved ? null : 'failed',
        }),
      )
    }
  }
  return rows
}

// ---------------------------------------------------------------------------
// Worktree checks
// ---------------------------------------------------------------------------

async function worktreeChecks(repoDir, head, previous, worktreeRoot) {
  check('repoRootOf resolves a git work tree', () => {
    equalPath(repoRootOf(repoDir), resolve(repoDir), 'repoRootOf')
  })

  check('repoRootOf returns null outside git', () => {
    const plain = join(worktreeRoot, '..', 'plain-dir')
    mkdirSync(plain, { recursive: true })
    equal(repoRootOf(plain), null, 'repoRootOf(plain)')
  })

  check('baseShaOf resolves HEAD and arbitrary refs', () => {
    equal(baseShaOf(repoDir), head, 'baseShaOf HEAD')
    equal(baseShaOf(repoDir, 'HEAD~1'), previous, 'baseShaOf HEAD~1')
    matches(head, /^[0-9a-f]{40}$/i, 'head sha')
  })

  check('baseShaOf rejects an unknown revision with detail', () => {
    const error = throws(() => baseShaOf(repoDir, 'no-such-ref'), 'cannot resolve base revision', 'baseShaOf')
    ok(error instanceof WorktreeError, 'expected a WorktreeError')
    includes(error.message, 'no-such-ref', 'error mentions the revision')
  })

  check('createWorktree creates an isolated detached worktree', () => {
    const handle = createWorktree({ repo: repoDir, root: worktreeRoot, name: 'isolation' })
    try {
      equal(handle.baseSha, head, 'handle.baseSha')
      equalPath(handle.repo, resolve(repoDir), 'handle.repo')
      ok(existsSync(handle.path), 'worktree path exists')
      const prefix = worktreeRoot.endsWith(sep) ? worktreeRoot : `${worktreeRoot}${sep}`
      ok(handle.path.startsWith(prefix), 'worktree path stays under the requested root')
      equal(readText(join(handle.path, 'tracked.txt')), 'three\n', 'worktree content at HEAD')
      const verified = verifyWorktree(handle)
      equal(verified.ok, true, 'verifyWorktree.ok')
      equal(verified.head, head, 'verifyWorktree.head')

      writeFileSync(join(handle.path, 'isolated-write.txt'), 'only-in-worktree\n', 'utf8')
      equal(existsSync(join(repoDir, 'isolated-write.txt')), false, 'main repo unaffected')
      equal(git(repoDir, ['status', '--porcelain']).trim(), '', 'main repo status clean')
      equal(handle.disposed, false, 'handle not disposed yet')
    } finally {
      if (!handle.disposed) disposeWorktree(handle)
    }
  })

  check('createWorktree honours the base parameter', () => {
    const handle = createWorktree({
      repo: repoDir,
      base: 'HEAD~1',
      root: worktreeRoot,
      name: 'base-ref',
    })
    try {
      equal(handle.baseSha, previous, 'baseSha from HEAD~1')
      equal(readText(join(handle.path, 'tracked.txt')), 'one\n', 'content at HEAD~1')
      equal(existsSync(join(handle.path, 'second.txt')), true, 'second commit content present')
    } finally {
      if (!handle.disposed) disposeWorktree(handle)
    }
  })

  check('verifyWorktree detects HEAD drift', () => {
    const handle = createWorktree({ repo: repoDir, root: worktreeRoot, name: 'drift' })
    try {
      git(handle.path, ['commit', '-q', '--allow-empty', '-m', 'drift', '--no-gpg-sign'])
      const error = throws(() => verifyWorktree(handle), 'drifted', 'verifyWorktree drift')
      includes(error.message, handle.baseSha, 'error includes expected SHA')
    } finally {
      if (!handle.disposed) disposeWorktree(handle)
    }
  })

  check('disposeWorktree removes the worktree and prunes metadata', () => {
    const handle = createWorktree({ repo: repoDir, root: worktreeRoot, name: 'dispose' })
    const path = handle.path
    const outcome = disposeWorktree(handle)
    equal(outcome.removed, true, 'dispose outcome')
    equal(existsSync(path), false, 'worktree directory removed')
    equal(handle.disposed, true, 'handle marked disposed')
    equal(disposeWorktree(handle).alreadyDisposed, true, 'dispose is idempotent')
    equal(gitWorktreeCount(repoDir), 1, 'only the main worktree remains registered')
  })

  check('resetWorktree discards committed/staged edits and ignored artifacts', () => {
    const handle = createWorktree({ repo: repoDir, root: worktreeRoot, name: 'reset' })
    try {
      // Simulate what an agent attempt can leave behind: an edit committed in
      // the worktree, a staged-but-uncommitted edit, an untracked file and an
      // ignored build artifact. All four must be gone before attempt 2.
      writeFileSync(join(handle.path, 'tracked.txt'), 'attempt-one\n', 'utf8')
      git(handle.path, ['add', 'tracked.txt'])
      git(handle.path, ['commit', '-q', '-m', 'attempt one edit', '--no-gpg-sign'])
      writeFileSync(join(handle.path, 'second.txt'), 'staged-edit\n', 'utf8')
      git(handle.path, ['add', 'second.txt'])
      writeFileSync(join(handle.path, 'untracked.txt'), 'junk\n', 'utf8')
      writeFileSync(join(handle.path, '.gitignore'), '*.log\n', 'utf8')
      writeFileSync(join(handle.path, 'artifact.log'), 'ignored-artifact\n', 'utf8')
      equal(git(handle.path, ['status', '--porcelain']).trim().length > 0, true, 'dirty before reset')

      const outcome = resetWorktree(handle)
      equal(outcome.ok, true, 'resetWorktree.ok')
      equalPath(outcome.path, handle.path, 'resetWorktree path')
      equal(readText(join(handle.path, 'tracked.txt')), 'three\n', 'committed edit discarded')
      equal(readText(join(handle.path, 'second.txt')), 'two\n', 'staged edit discarded')
      equal(git(handle.path, ['rev-parse', 'HEAD']).trim(), handle.baseSha, 'HEAD back at the base commit')
      equal(git(handle.path, ['status', '--porcelain']).trim(), '', 'worktree is clean after reset')
      equal(existsSync(join(handle.path, 'untracked.txt')), false, 'untracked file removed')
      equal(existsSync(join(handle.path, 'artifact.log')), false, 'ignored artifact removed')
    } finally {
      if (!handle.disposed) disposeWorktree(handle)
    }
  })

  check('resetWorktree rejects handles without a path or baseSha', () => {
    throws(() => resetWorktree(null), 'requires a worktree handle', 'null handle')
    throws(() => resetWorktree({}), 'with a path', 'missing path')
    throws(() => resetWorktree({ path: repoDir }), 'no valid baseSha', 'missing baseSha')
  })

  await checkAsync('withWorktree disposes even when the callback throws', async () => {
    let inside = null
    const error = await throwsAsync(
      () =>
        withWorktree({ repo: repoDir, root: worktreeRoot, name: 'with-error' }, async (handle) => {
          inside = handle.path
          ok(existsSync(inside), 'worktree exists inside callback')
          throw new Error('callback-boom')
        }),
      'callback-boom',
      'withWorktree error passthrough',
    )
    equal(error.message.includes('callback-boom'), true, 'callback error preserved')
    equal(existsSync(inside), false, 'worktree removed after error')
  })

  await checkAsync('withWorktree returns the callback value and cleans up', async () => {
    let inside = null
    const value = await withWorktree(
      { repo: repoDir, root: worktreeRoot, name: 'with-return' },
      async (handle) => {
        inside = handle.path
        return 42
      },
    )
    equal(value, 42, 'callback return value')
    equal(existsSync(inside), false, 'worktree removed after success')
  })
}

// ---------------------------------------------------------------------------
// Bank checks
// ---------------------------------------------------------------------------

async function bankChecks(repoDir, tempRoot) {
  const bankName = 'coding-agent::selftest bank+slash/path'
  const fake = await startFakeBank({ bank: bankName })
  let captured = null
  const fingerprintFile = join(tempRoot, 'fingerprints', 'bank-fingerprint.json')

  try {
    check('resolveBank uses daemon and derived-bank defaults', () => {
      const resolved = resolveBank({ repo: repoDir })
      equal(resolved.apiUrl, 'http://127.0.0.1:9077', 'default apiUrl')
      equal(resolved.bank, `coding-agent::${basename(repoDir)}`, 'default bank')
      equal(resolved.tokenSet, false, 'no token by default')
      equal(resolved.source.apiUrl, 'default', 'apiUrl source')
      equal(resolved.source.bank, 'default', 'bank source')
    })

    check('resolveBank gives arguments precedence over env', () => {
      process.env.HINDSIGHT_API_URL = 'http://env.example:9999/'
      process.env.HINDSIGHT_BANK_ID = 'env-bank'
      process.env.HINDSIGHT_API_TOKEN = 'env-token'
      try {
        const fromEnv = resolveBank({ repo: repoDir })
        equal(fromEnv.apiUrl, 'http://env.example:9999', 'env apiUrl normalized')
        equal(fromEnv.bank, 'env-bank', 'env bank')
        equal(fromEnv.token, 'env-token', 'env token')
        equal(fromEnv.tokenSet, true, 'env token set')
        equal(fromEnv.source.apiUrl, 'env', 'env apiUrl source')

        const fromArgs = resolveBank({
          repo: repoDir,
          apiUrl: 'http://arg.example:1234/',
          bank: 'arg-bank',
          token: 'arg-token',
        })
        equal(fromArgs.apiUrl, 'http://arg.example:1234', 'arg apiUrl normalized')
        equal(fromArgs.bank, 'arg-bank', 'arg bank')
        equal(fromArgs.token, 'arg-token', 'arg token')
        equal(fromArgs.source.bank, 'argument', 'arg bank source')
      } finally {
        delete process.env.HINDSIGHT_API_URL
        delete process.env.HINDSIGHT_BANK_ID
        delete process.env.HINDSIGHT_API_TOKEN
      }
    })

    check('uniqueBankId appends a readable timestamp and random suffix', () => {
      const fixed = new Date('2026-11-23T12:01:02.345Z')
      const first = uniqueBankId('coding-agent::demo', { now: fixed, random: () => 0.123456 })
      matches(first, /^coding-agent::demo--eval-20261123-120102-[0-9a-z]{6}/, 'timestamp + random suffix')
      const second = uniqueBankId('coding-agent::demo', { now: fixed, random: () => 0.123456 })
      ok(first !== second, 'the process counter keeps repeated draws unique')
      throws(() => uniqueBankId('  '), 'non-empty', 'empty base rejected')
    })

    await checkAsync('probeCapabilities reads separated embeddings and operation validator flags', async () => {
      const capable = await startFakeBank({
        bank: 'cap-bank',
        capabilities: {
          embedding: { separate_embeddings: true },
          operation_validator: { available: true },
        },
      })
      try {
        const result = await probeCapabilities({ apiUrl: capable.apiUrl })
        equal(result.ok, true, 'capability probe ok')
        equal(result.version, '1.2.0', 'server version')
        equal(result.embedding.separated, true, 'separated embeddings detected')
        equal(result.operationValidator.available, true, 'operation validator detected')
      } finally {
        await capable.close()
      }
      const missing = await probeCapabilities({ apiUrl: fake.apiUrl })
      equal(missing.ok, false, 'no capability endpoint is not reported as supported')
      equal(missing.status, 404, 'all-404 status')
      equal(missing.embedding.separated, null, 'unknown embedding capability')
    })

    check('canonicalJson sorts keys recursively and preserves arrays', () => {
      equal(canonicalJson({ b: 2, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":2}', 'canonical json')
      equal(canonicalJson({ list: [{ z: 1, y: 2 }] }), '{"list":[{"y":2,"z":1}]}', 'canonical arrays')
      equal(
        fingerprintOf({ tree: { roots: [{ name: 'a', id: '1' }] }, stats: { y: 2, x: 1 } }),
        fingerprintOf({ tree: { roots: [{ id: '1', name: 'a' }] }, stats: { x: 1, y: 2 } }),
        'fingerprint independent of key order',
      )
    })

    await checkAsync('captureFingerprint reads the encoded bank tree and stats', async () => {
      captured = await captureFingerprint({
        apiUrl: fake.apiUrl,
        bank: bankName,
        token: 'tok-123',
        timeoutMs: 5000,
      })
      equal(captured.bankId, bankName, 'bankId preserved')
      equal(captured.apiUrl, fake.apiUrl, 'apiUrl')
      matches(captured.fingerprint, /^[0-9a-f]{64}$/, 'sha256 fingerprint')
      equal(captured.tree.roots.length, 1, 'tree roots')
      equal(captured.stats.total_nodes, 3, 'stats total_nodes')
      ok(captured.capturedAt, 'capturedAt set')

      const encoded = encodeURIComponent(bankName)
      includes(encoded, '%3A', 'encodeURIComponent encodes colons')
      includes(encoded, '%20', 'encodeURIComponent encodes spaces')
      includes(encoded, '%2F', 'encodeURIComponent encodes slashes')
      const paths = fake.state.requests.map((request) => request.pathname)
      includes(paths.join('\n'), `/v1/default/banks/${encoded}/pages/tree`, 'encoded tree path')
      includes(paths.join('\n'), `/v1/default/banks/${encoded}/stats`, 'encoded stats path')
      const treeRequest = fake.state.requests.find((request) =>
        request.pathname.endsWith('/pages/tree'),
      )
      equal(treeRequest.authorization, 'Bearer tok-123', 'Bearer token only when provided')
    })

    await checkAsync('captureFingerprint is stable while the bank is unchanged', async () => {
      const second = await captureFingerprint({
        apiUrl: fake.apiUrl,
        bank: bankName,
        timeoutMs: 5000,
      })
      equal(second.fingerprint, captured.fingerprint, 'stable fingerprint')
      const last = fake.state.requests.at(-1)
      ok(last.pathname.endsWith('/stats'), 'last request was stats')
      const treeRequest = fake.state.requests
        .filter((request) => request.pathname.endsWith('/pages/tree'))
        .at(-1)
      equal(treeRequest.authorization, null, 'no Authorization header without a token')
    })

    await checkAsync('fingerprint files round-trip and verify', async () => {
      const written = writeFingerprint(fingerprintFile, captured)
      equal(written, fingerprintFile, 'writeFingerprint path')
      const loaded = readFingerprint(fingerprintFile)
      equal(loaded.fingerprint, captured.fingerprint, 'fingerprint round-trip')
      equal(loaded.bankId, bankName, 'bankId round-trip')
      const verification = await verifyFingerprint(fingerprintFile, {
        apiUrl: fake.apiUrl,
        bank: bankName,
        timeoutMs: 5000,
      })
      equal(verification.ok, true, 'verifyFingerprint ok')
      equal(verification.diffs.length, 0, 'no diffs')
    })

    check('readFingerprint rejects malformed files', () => {
      const broken = join(tempRoot, 'fingerprints', 'broken.json')
      writeFileSync(broken, JSON.stringify({ fingerprint: 'nope', tree: {}, stats: {} }), 'utf8')
      throws(() => readFingerprint(broken), 'sha256', 'invalid fingerprint file')
    })

    await checkAsync('verifyFingerprint and assertFrozen detect bank drift', async () => {
      fake.state.stats.total_nodes = 4
      try {
        const failed = await verifyFingerprint(captured, {
          apiUrl: fake.apiUrl,
          bank: bankName,
          timeoutMs: 5000,
        })
        equal(failed.ok, false, 'verifyFingerprint not ok after drift')
        ok(failed.diffs.length > 0, 'diffs reported')
        ok(
          failed.diffs.some((diff) => diff.includes('stats.total_nodes')),
          `expected a stats.total_nodes diff, got ${JSON.stringify(failed.diffs)}`,
        )
        equal(failed.actual.stats.total_nodes, 4, 'fresh capture reflects the new state')

        const error = await throwsAsync(
          () => assertFrozen(captured, { apiUrl: fake.apiUrl, bank: bankName, timeoutMs: 5000 }),
          'fingerprint changed',
          'assertFrozen drift error',
        )
        includes(error.message, captured.fingerprint, 'assertFrozen names the frozen fingerprint')
        ok(error instanceof BankError, 'assertFrozen throws BankError')
      } finally {
        fake.state.stats.total_nodes = 3
      }
    })

    await checkAsync('operation bookkeeping does not change the frozen fingerprint', async () => {
      fake.state.stats.operations_by_status = { completed: 25 }
      fake.state.stats.pending_operations = 2
      fake.state.stats.last_consolidated_at = '2026-02-01T00:00:00Z'
      try {
        const verification = await verifyFingerprint(captured, {
          apiUrl: fake.apiUrl,
          bank: bankName,
          timeoutMs: 5000,
        })
        equal(verification.ok, true, 'operation-only change stays ok')
        equal(verification.diffs.length, 0, 'no diffs for operation-only change')
        equal(verification.actual.fingerprint, captured.fingerprint, 'fingerprint ignores bookkeeping')
        equal(
          Object.keys(fingerprintStats({ operations_by_status: {}, pending_operations: 1 })).length,
          0,
          'fingerprintStats filters every bookkeeping key',
        )

        fake.state.stats.total_nodes = 4
        const drifted = await verifyFingerprint(captured, {
          apiUrl: fake.apiUrl,
          bank: bankName,
          timeoutMs: 5000,
        })
        equal(drifted.ok, false, 'memory change still fails')
        ok(
          drifted.diffs.some((diff) => diff.includes('stats.total_nodes')),
          `memory diff reported, got ${JSON.stringify(drifted.diffs)}`,
        )
      } finally {
        fake.state.stats.total_nodes = 3
        delete fake.state.stats.operations_by_status
        delete fake.state.stats.pending_operations
        delete fake.state.stats.last_consolidated_at
      }
    })

    await checkAsync('page refresh metadata does not change the frozen fingerprint', async () => {
      const root = fake.state.tree.roots[0]
      root.timestamp = '2026-04-01T00:00:00Z'
      root.is_stale = true
      root.last_refresh_failed_at = null
      try {
        const verification = await verifyFingerprint(captured, {
          apiUrl: fake.apiUrl,
          bank: bankName,
          timeoutMs: 5000,
        })
        equal(verification.ok, true, 'refresh metadata change stays ok')
        equal(verification.actual.fingerprint, captured.fingerprint, 'fingerprint ignores refresh metadata')
        equal(
          Object.keys(fingerprintTree({ timestamp: 'x', roots: [{ is_stale: true, name: 'a' }] })).includes(
            'timestamp',
          ),
          false,
          'fingerprintTree drops refresh metadata at every depth',
        )

        root.name = 'Renamed Root'
        const drifted = await verifyFingerprint(captured, {
          apiUrl: fake.apiUrl,
          bank: bankName,
          timeoutMs: 5000,
        })
        equal(drifted.ok, false, 'page structure change still fails')
        ok(
          drifted.diffs.some((diff) => diff.includes('tree.roots[0].name')),
          `page diff reported, got ${JSON.stringify(drifted.diffs)}`,
        )
      } finally {
        root.name = 'Selftest Root'
        delete root.timestamp
        delete root.is_stale
        delete root.last_refresh_failed_at
      }
    })

    await checkAsync('captureFingerprint falls back to the legacy knowledge-base tree', async () => {
      const legacy = await startFakeBank({ bank: 'legacy-bank', legacyOnly: true })
      try {
        const fingerprint = await captureFingerprint({
          apiUrl: legacy.apiUrl,
          bank: 'legacy-bank',
          timeoutMs: 5000,
        })
        equal(fingerprint.tree.roots.length, 1, 'legacy tree captured')
        const paths = legacy.state.requests.map((request) => request.pathname)
        includes(paths.join('\n'), '/pages/tree', 'modern path attempted first')
        includes(paths.join('\n'), '/knowledge-base/tree', 'legacy alias used')
      } finally {
        await legacy.close()
      }
    })

    await checkAsync('captureFingerprint explains an unknown bank', async () => {
      const error = await throwsAsync(
        () =>
          captureFingerprint({
            apiUrl: fake.apiUrl,
            bank: 'not-the-selftest-bank',
            timeoutMs: 5000,
          }),
        'no Pages tree',
        'unknown bank error',
      )
      includes(error.message, 'HTTP 404', 'error includes the 404 status')
    })
  } finally {
    await fake.close()
  }
}

// ---------------------------------------------------------------------------
// Plugin env-override checks (tier table)
// ---------------------------------------------------------------------------

function tierEnvChecks() {
  const tierTable = { light: 800, normal: 1400, deep: 2400 }

  check('parseTierEnv parses the documented tier spellings', () => {
    deepEqual(parseTierEnv('800,1400,2400'), tierTable, 'CSV form')
    deepEqual(parseTierEnv('800/1400/2400'), tierTable, 'slash form')
    deepEqual(parseTierEnv(' 800 , 1400 , 2400 '), tierTable, 'whitespace around separators')
    deepEqual(parseTierEnv('{"light":800,"normal":1400,"deep":2400}'), tierTable, 'JSON object form')
  })

  check('parseTierEnv returns null for undefined, empty or unparseable values', () => {
    equal(parseTierEnv(undefined), null, 'undefined')
    equal(parseTierEnv(null), null, 'null')
    equal(parseTierEnv(''), null, 'empty string')
    equal(parseTierEnv('   '), null, 'blank string')
    equal(parseTierEnv('800,1400'), null, 'partial CSV')
    equal(parseTierEnv('800,1400,2400,3000'), null, 'too many CSV values')
    equal(parseTierEnv('{"light":800}'), null, 'partial JSON object')
    equal(parseTierEnv('{"light":"800","normal":1400,"deep":2400}'), null, 'JSON values must be numbers')
    equal(parseTierEnv('{"light":800,"normal":1400,"deep":2400,}'), null, 'invalid JSON')
    equal(parseTierEnv('many'), null, 'garbage')
  })

  check('normalizeConfig lets HINDSIGHT_TUNER_BUDGET_TIERS win over the bundle row', () => {
    equal(TUNER_ENV_KEYS.budgetTiers, 'HINDSIGHT_TUNER_BUDGET_TIERS', 'env key')
    deepEqual(
      normalizeConfig({ budgetTiers: { light: 100, normal: 200, deep: 300 } }, {
        [TUNER_ENV_KEYS.budgetTiers]: '800,1400,2400',
      }).budgetTiers,
      tierTable,
      'env override wins',
    )
    deepEqual(
      normalizeConfig({ budgetTiers: { light: 100, normal: 200, deep: 300 } }, {}).budgetTiers,
      { light: 100, normal: 200, deep: 300 },
      'bundle row kept without the env var',
    )
    deepEqual(normalizeConfig({}, {}).budgetTiers, { light: 800, normal: 1600, deep: 3000 }, 'schema default')
    equal(
      normalizeConfig({}, { [TUNER_ENV_KEYS.budgetTiers]: 'not-tiers' }).budgetTiers,
      'not-tiers',
      'unparseable override passes through raw instead of defaulting',
    )
  })

  check('an invalid tier env override is reported by validateSettings', () => {
    const garbage = validateSettings(normalizeConfig({}, { [TUNER_ENV_KEYS.budgetTiers]: 'not-tiers' }))
    equal(garbage.issues.some((issue) => issue.field === 'budgetTiers'), true, 'unparseable value reported')
    const unordered = validateSettings(normalizeConfig({}, { [TUNER_ENV_KEYS.budgetTiers]: '2400,800,1200' }))
    equal(unordered.issues.some((issue) => issue.field === 'budgetTiers'), true, 'parsed but unordered tiers reported')
    equal(
      validateSettings(normalizeConfig({}, { [TUNER_ENV_KEYS.budgetTiers]: '800/1400/2400' })).issues
        .some((issue) => issue.field === 'budgetTiers'),
      false,
      'a valid override introduces no issue',
    )
  })
}

// ---------------------------------------------------------------------------
// Stats checks
// ---------------------------------------------------------------------------

function statsChecks() {
  check('mulberry32 is deterministic per seed and differs across seeds', () => {
    const one = mulberry32(7)
    const two = mulberry32(7)
    const other = mulberry32(8)
    const first = [one(), one(), one(), one()]
    const second = [two(), two(), two(), two()]
    deepEqual(first, second, 'same seed same sequence')
    ok(first[0] !== other(), 'different seed differs')
    ok(first.every((value) => value >= 0 && value < 1), 'values in [0,1)')
  })

  check('costOfRow applies per-million-token prices', () => {
    const prices = {
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheReadPerMTok: 0.3,
      cacheWritePerMTok: 3.75,
    }
    const row = makeRow({
      tokens: 4_500_000,
      usage: { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 1_000_000 },
    })
    approx(costOfRow(row, prices), 14.85, 1e-9, 'cost')
  })

  check('costOfRow falls back to total tokens when all prices are zero', () => {
    const row = makeRow({ tokens: 1234, usage: null })
    equal(costOfRow(row, ZERO_PRICES), 1234, 'zero-price cost is a token count')
    equal(costOfRow(makeRow({ tokens: 10, usage: { input: 4, output: 6 } })), 10, 'usage tokens')
    equal(
      costOfRow(makeRow({ tokens: 15, usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 } })),
      15,
      'proxy follows the canonical token count when usage has cache tokens',
    )
  })

  check('costOfRow prices token-only rows at the input rate', () => {
    const prices = { inputPerMTok: 5, outputPerMTok: 99, cacheReadPerMTok: 1, cacheWritePerMTok: 1 }
    approx(costOfRow(makeRow({ tokens: 2_000_000, usage: null }), prices), 10, 1e-9, 'token-only cost')
  })

  check('costOfRow prices positive tokens reported with all-zero usage', () => {
    const prices = { inputPerMTok: 5, outputPerMTok: 99, cacheReadPerMTok: 1, cacheWritePerMTok: 1 }
    const row = makeRow({
      tokens: 2_000_000,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })
    // The all-zero usage object used to take the weighted branch and price the
    // row at 0 USD, hiding real spend.
    approx(costOfRow(row, prices), 10, 1e-9, 'zero usage cost priced at the input rate')
    equal(costOfRow(row, ZERO_PRICES), 2_000_000, 'zero-price proxy still follows the token count')
  })

  check('summarizeArm computes attempt-aware metrics', () => {
    const rows = [
      makeRow({ taskId: 't1', attempt: 1, passed: false, tokens: 100, durationMs: 10 }),
      makeRow({ taskId: 't1', attempt: 2, passed: true, tokens: 50, durationMs: 5 }),
      makeRow({ taskId: 't2', attempt: 1, passed: false, tokens: 100, durationMs: 20 }),
      makeRow({ taskId: 't2', attempt: 2, passed: false, tokens: 100, durationMs: 20 }),
      makeRow({ taskId: 't2', attempt: 3, passed: false, tokens: 100, durationMs: 20 }),
    ]
    const summary = summarizeArm(rows)
    equal(summary.arm, 'A', 'arm')
    equal(summary.tasks, 2, 'tasks')
    equal(summary.runs, 2, 'runs')
    equal(summary.attempts, 5, 'attempts')
    equal(summary.successRate, 50, 'success rate')
    equal(summary.firstAttemptSuccessRate, 0, 'first-attempt success')
    equal(summary.attemptsToSuccessMean, 2, 'attempts to success')
    equal(summary.failedTasks, 1, 'failed tasks')
    equal(summary.incomplete, 0, 'incomplete')
    equal(summary.costPerSolved, 450, 'cost per solved (token proxy)')
    equal(summary.tokens, 225, 'mean tokens per run')
    equal(summary.tokensPerSuccess, 450, 'tokens per success')
    equal(summary.durationP50Ms, 15, 'p50 duration')
    equal(summary.durationP95Ms, 60, 'p95 duration')
  })

  check('memoryValue splits benefit and tax against the no-memory baseline', () => {
    const rows = [
      makeRow({ taskId: 't1', arm: 'A0', passed: true }),
      makeRow({ taskId: 't2', arm: 'A0', passed: true }),
      makeRow({ taskId: 't3', arm: 'A0', passed: false }),
      makeRow({ taskId: 't1', arm: 'A3', passed: true }),
      makeRow({ taskId: 't2', arm: 'A3', passed: false }),
      makeRow({ taskId: 't3', arm: 'A3', passed: true }),
    ]
    const value = memoryValue(rows, { baseline: 'A0' })
    equal(value.baseline, 'A0', 'baseline')
    equal(value.tasks, 3, 'paired tasks')
    equal(value.arms.length, 1, 'one treatment arm')
    const [arm] = value.arms
    equal(arm.arm, 'A3', 'arm')
    equal(arm.tasks, 3, 'arm tasks')
    approx(arm.benefit, 1 / 3, 1e-4, 'benefit')
    approx(arm.tax, 1 / 3, 1e-4, 'tax')
    approx(arm.netValue, 0, 1e-4, 'net value')
    deepEqual(arm.improvedTaskIds, ['t3'], 'improved tasks')
    deepEqual(arm.regressedTaskIds, ['t2'], 'regressed tasks')
  })

  check('memoryValue auto-detects R0/A0, skips missing baselines and formats', () => {
    const rows = [
      makeRow({ taskId: 't1', arm: 'R0', passed: false }),
      makeRow({ taskId: 't1', arm: 'A3', passed: true }),
    ]
    const auto = memoryValue(rows)
    equal(auto.baseline, 'R0', 'auto baseline')
    approx(auto.arms[0].benefit, 1, 1e-9, 'full benefit')
    approx(auto.arms[0].tax, 0, 1e-9, 'no tax')
    matches(formatMemoryValue(auto), /memory value vs R0/, 'formatted block names the baseline')
    const none = memoryValue([makeRow({ taskId: 't1', arm: 'A3', passed: true })])
    equal(none.baseline, null, 'no baseline found')
    deepEqual(none.arms, [], 'no treatment arms without a baseline')
    equal(formatMemoryValue(none), null, 'no block without a baseline')
    throws(() => memoryValue(rows, { baseline: 'A9' }), 'not among the rows', 'unknown baseline rejected')
  })

  check('memoryValue splits trim tax from distraction tax', () => {
    const rows = [
      makeRow({ taskId: 't1', arm: 'A0', passed: true }),
      makeRow({ taskId: 't2', arm: 'A0', passed: true }),
      makeRow({ taskId: 't3', arm: 'A0', passed: true }),
      makeRow({ taskId: 't1', arm: 'A3', passed: false, trimmed: true }),
      makeRow({ taskId: 't2', arm: 'A3', passed: false, omittedBlocks: 2 }),
      makeRow({ taskId: 't3', arm: 'A3', passed: false }),
    ]
    const value = memoryValue(rows, { baseline: 'A0' })
    const [arm] = value.arms
    approx(arm.tax, 1, 1e-3, 'every regressed task counts as tax')
    approx(arm.trimTax, 2 / 3, 1e-3, 'cut and omitted tasks are trim tax')
    approx(arm.distractionTax, 1 / 3, 1e-3, 'a regression without trim metadata is distraction tax')
    matches(formatMemoryValue(value), /arm\s+benefit\s+tax\s+trim\s+distract\s+net/, 'columns name both taxes')
  })

  check('memoryValue reports MIDR and memoryGate enforces the 5% ceiling', () => {
    const rows = [
      makeRow({ taskId: 't1', arm: 'A0', passed: true }),
      makeRow({ taskId: 't2', arm: 'A0', passed: true }),
      makeRow({ taskId: 't3', arm: 'A0', passed: true }),
      makeRow({ taskId: 't4', arm: 'A0', passed: true }),
      makeRow({ taskId: 't1', arm: 'A3', passed: true }),
      makeRow({ taskId: 't2', arm: 'A3', passed: true }),
      makeRow({ taskId: 't3', arm: 'A3', passed: true }),
      makeRow({ taskId: 't4', arm: 'A3', passed: false }),
    ]
    const value = memoryValue(rows, { baseline: 'A0' })
    approx(value.arms[0].midr, 0.25, 1e-4, 'MIDR is the weighted regressed share')
    approx(value.arms[0].midrTasks, 0.25, 1e-4, 'single-attempt MIDR matches the task-count form')
    const gate = memoryGate(value)
    equal(gate.passed, false, '25% degradation fails the default 5% ceiling')
    equal(gate.arms[0].degraded, 1, 'one degraded task')
    equal(memoryGate(value, { threshold: 0.25 }).passed, true, 'a 25% ceiling admits it')
    throws(() => memoryGate(value, { threshold: 1.2 }), 'between 0 and 1', 'invalid threshold rejected')
    equal(memoryGate(null), null, 'no memory block -> no gate')
    matches(formatMemoryValue(value), /midr/, 'MIDR column is rendered')

    // With repeats the weighted definition discounts a task the baseline only
    // partly solved: t1 loses one of two repeats (loss 0.5) while t2 is intact,
    // so MIDR = 0.5 / Σ ȳ_B (=2) = 0.25, not the 0.5 task-count share.
    const repeated = memoryValue([
      makeRow({ taskId: 't1', arm: 'A0', repeat: 0, passed: true }),
      makeRow({ taskId: 't1', arm: 'A0', repeat: 1, passed: true }),
      makeRow({ taskId: 't2', arm: 'A0', repeat: 0, passed: true }),
      makeRow({ taskId: 't2', arm: 'A0', repeat: 1, passed: true }),
      makeRow({ taskId: 't1', arm: 'A3', repeat: 0, passed: true }),
      makeRow({ taskId: 't1', arm: 'A3', repeat: 1, passed: false }),
      makeRow({ taskId: 't2', arm: 'A3', repeat: 0, passed: true }),
      makeRow({ taskId: 't2', arm: 'A3', repeat: 1, passed: true }),
    ], { baseline: 'A0' })
    approx(repeated.arms[0].midr, 0.25, 1e-4, 'MIDR weights the fractional loss')
    approx(repeated.arms[0].midrTasks, 0.5, 1e-4, 'the task-count form reports the regressed share')
    // A baseline that solved nothing has no degradation base: 0, not NaN.
    const emptyBaseline = memoryValue([
      makeRow({ taskId: 't1', arm: 'A0', passed: false }),
      makeRow({ taskId: 't1', arm: 'A3', passed: false }),
    ], { baseline: 'A0' })
    approx(emptyBaseline.arms[0].midr, 0, 1e-9, 'an unsolved baseline yields zero degradation')
  })

  check('generalizationCheck warns without a held-out split and second family', () => {
    const warning = generalizationCheck([{ id: 't1', set: 'screening' }, { id: 't2' }], { agent: 'claude' })
    equal(warning.training, 1, 'screening counts as training')
    equal(warning.heldout, 0, 'no held-out tasks')
    ok(warning.warnings.some((line) => line.includes('training/held-out')), 'split warning')
    ok(warning.warnings.some((line) => line.includes('single agent family')), 'family warning')
    const good = generalizationCheck(
      [{ id: 't1', set: 'training' }, { id: 't2', set: 'confirmation' }],
      { agent: 'claude gpt' },
    )
    equal(good.warnings.length, 0, 'training/held-out + two families is clean')
    const dshAndClaude = generalizationCheck(
      [{ id: 't1', set: 'training' }, { id: 't2', set: 'heldout' }],
      { agent: ['dsh', 'claude'] },
    )
    equal(dshAndClaude.warnings.length, 0, 'dsh is recognized alongside claude as a distinct harness/family')
  })

  check('assertComplete accepts a complete experiment including timeout rows', () => {
    const tasks = [
      { id: 't1', maxAttempts: 3 },
      { id: 't2', maxAttempts: 2 },
    ]
    const rows = completeRows({ tasks, arms: ['A', 'B'], repeats: 2 })
    const result = assertComplete(rows, { tasks, arms: ['A', 'B'], repeats: 2, maxAttempts: 3 })
    equal(result.ok, true, 'complete experiment ok')
    deepEqual(result.problems, [], 'no problems')

    const filtered = rows.filter((row) => row.failureSignature !== 'timeout')
    const timeoutOnly = filtered.length < rows.length
    ok(timeoutOnly, 'timeout rows exist in the fixture')
    equal(
      assertComplete(filtered, { tasks, arms: ['A', 'B'], repeats: 2 }).ok,
      false,
      'dropping timeout rows is a completeness problem',
    )
  })

  check('assertComplete detects a missing (task, arm, repeat) run', () => {
    const tasks = [
      { id: 't1', maxAttempts: 3 },
      { id: 't2', maxAttempts: 2 },
    ]
    const rows = completeRows({ tasks, arms: ['A', 'B'], repeats: 2 })
    const missing = rows.filter(
      (row) => !(row.taskId === 't2' && row.arm === 'B' && row.repeat === 1),
    )
    const result = assertComplete(missing, { tasks, arms: ['A', 'B'], repeats: 2 })
    equal(result.ok, false, 'missing run detected')
    ok(
      result.problems.some((problem) => problem.includes('missing run') && problem.includes('arm B')),
      `expected a missing-run problem, got ${JSON.stringify(result.problems)}`,
    )
  })

  check('assertComplete detects attempt overflow and malformed passed flags', () => {
    const tasks = [{ id: 't1', maxAttempts: 2 }]
    const base = completeRows({ tasks, arms: ['A'], repeats: 1 })
    const overflow = [...base, makeRow({ taskId: 't1', arm: 'A', attempt: 3, passed: false })]
    const overflowResult = assertComplete(overflow, { tasks, arms: ['A'], repeats: 1 })
    equal(overflowResult.ok, false, 'overflow detected')
    ok(
      overflowResult.problems.some((problem) => problem.includes('exceeds maxAttempts 2')),
      `expected an overflow problem, got ${JSON.stringify(overflowResult.problems)}`,
    )

    const malformed = base.map((row) => (row.attempt === 1 ? { ...row, passed: undefined } : row))
    const malformedResult = assertComplete(malformed, { tasks, arms: ['A'], repeats: 1 })
    equal(malformedResult.ok, false, 'malformed passed detected')
    ok(
      malformedResult.problems.some((problem) => problem.includes('expected boolean')),
      `expected a passed-boolean problem, got ${JSON.stringify(malformedResult.problems)}`,
    )
  })

  check('pairedComparison finds a uniform 20% cost win', () => {
    const tasks = ['t0', 't1', 't2', 't3', 't4']
    const baseline = pairedRows({ arm: 'A', tasks, cost: 100 })
    const treatment = pairedRows({ arm: 'B', tasks, cost: 80 })
    const comparison = pairedComparison(baseline, treatment, { seed: 20260101, bootstraps: 4000 })
    equal(comparison.armBaseline, 'A', 'baseline arm')
    equal(comparison.armTreatment, 'B', 'treatment arm')
    equal(comparison.difference, 'B - A (treatment - baseline)', 'direction label')
    equal(comparison.nTasks, tasks.length, 'task count')
    const cost = comparison.metrics.costPerSolved
    equal(cost.n, tasks.length, 'cost n')
    equal(cost.meanDiff, -20, 'mean cost difference')
    ok(cost.ciHigh < 0, `95% CI must be entirely below 0, got [${cost.ciLow}, ${cost.ciHigh}]`)
    ok(cost.pValue < 0.05, `p-value must be < 0.05, got ${cost.pValue}`)
    equal(cost.signs.negative, tasks.length, 'all tasks favour treatment cost')
    const attempts = comparison.metrics.attempts
    equal(attempts.meanDiff, 0, 'attempts identical')
    equal(comparison.metrics.success.meanDiff, 0, 'success identical')
    deepEqual(comparison.tasks, [...tasks].sort(), 'tasks sorted')
  })

  check('pairedComparison of identical arms straddles zero', () => {
    const tasks = ['t0', 't1', 't2', 't3']
    const baseline = pairedRows({ arm: 'A', tasks, cost: 100 })
    const treatment = pairedRows({ arm: 'B', tasks, cost: 100 })
    const comparison = pairedComparison(baseline, treatment)
    for (const key of ['costPerSolved', 'attempts', 'success']) {
      const metric = comparison.metrics[key]
      equal(metric.meanDiff, 0, `${key} mean difference`)
      ok(metric.ciLow <= 0 && metric.ciHigh >= 0, `${key} CI should straddle 0`)
    }
    equal(comparison.metrics.costPerSolved.pValue, 1, 'p-value for identical arms')
  })

  check('pairedComparison is deterministic and pairs only shared tasks', () => {
    const tasks = ['t0', 't1', 't2']
    const baseline = pairedRows({ arm: 'A', tasks, cost: 100 })
    const treatment = pairedRows({ arm: 'B', tasks, cost: 90 })
    const extra = pairedRows({ arm: 'B', tasks: ['t9'], cost: 1 })
    const first = pairedComparison(baseline, [...treatment, ...extra], { seed: 5, bootstraps: 500 })
    const second = pairedComparison(baseline, [...treatment, ...extra], { seed: 5, bootstraps: 500 })
    equal(first.nTasks, 3, 'only shared tasks are paired')
    deepEqual(first.metrics.costPerSolved, second.metrics.costPerSolved, 'deterministic bootstrap')
    equal(first.metrics.costPerSolved.meanDiff, -10, 'cost difference')
  })

  // Cost-integrity fixtures. A solves every task on attempt 2 at 100 tokens per
  // attempt (200 per run). B solves only t3 but is much cheaper per attempt (10):
  // B's spend on the zero-success tasks t1/t2 used to disappear from the paired
  // cost comparison because `costPerSolved` divided only by solved runs.
  const costTaskIds = ['t1', 't2', 't3']
  const costRowsA = []
  for (const taskId of costTaskIds) {
    costRowsA.push(makeRow({ taskId, arm: 'A', attempt: 1, passed: false, tokens: 100 }))
    costRowsA.push(makeRow({ taskId, arm: 'A', attempt: 2, passed: true, tokens: 100 }))
  }
  const costRowsB = []
  for (const taskId of costTaskIds) {
    const attempts = taskId === 't3' ? 1 : 3
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      costRowsB.push(makeRow({ taskId, arm: 'B', attempt, passed: taskId === 't3', tokens: 10 }))
    }
  }

  check('summarizeArm reports cost per assigned run for a zero-success arm', () => {
    const summaryA = summarizeArm(costRowsA)
    const summaryB = summarizeArm(costRowsB)
    equal(summaryA.costUnit, 'tokens', 'no price table means the token proxy unit')
    equal(summaryA.costPerSolved, 200, 'A cost per solved still divides by solved runs')
    equal(summaryA.costPerAssigned, 200, 'A cost per assigned divides by all runs')
    equal(summaryB.tasks, 3, 'B is assigned all three tasks')
    equal(summaryB.failedTasks, 2, 'B solved only t3')
    equal(summaryB.costPerSolved, 70, 'B solved-task-only cost keeps the old denominator')
    equal(summaryB.costPerAssigned, 23.333333, 'B cost per assigned counts every run, solved or not')
    equal(
      summarizeArm(costRowsB, { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 1, cacheWritePerMTok: 1 })
        .costUnit,
      'usd',
      'a non-zero price table yields the USD unit',
    )
    equal(summarizeArm(costRowsB, ZERO_PRICES).costUnit, 'tokens', 'an all-zero table is the token proxy, not USD')
    approx(
      summarizeArm(costRowsB, undefined, { valuePerSolved: 100 }).utilityPerRun,
      10,
      1e-6,
      'B utility charges failed attempts: (-30 - 30 + 90) / 3',
    )
    equal(summarizeArm(costRowsB).utilityPerRun, null, 'utility is null without valuePerSolved')
    approx(
      summarizeArm(costRowsB, undefined, { valuePerSolved: 0 }).utilityPerRun,
      -23.333333,
      1e-6,
      'value 0 charges the whole spend, including failed attempts',
    )
    const empty = summarizeArm([])
    equal(empty.costPerAssigned, null, 'an empty arm has no cost per assigned')
    equal(empty.costUnit, 'tokens', 'an empty arm still names its unit')
    equal(empty.utilityPerRun, null, 'an empty arm has no utility')
  })

  check('pairedComparison keeps zero-success tasks in cost/assigned and utility', () => {
    const comparison = pairedComparison(costRowsA, costRowsB, { seed: 7, bootstraps: 500, valuePerSolved: 100 })
    equal(comparison.nTasks, 3, 'all shared tasks paired')
    equal(comparison.costUnit, 'tokens', 'cost unit comes from the absent price table')
    equal(comparison.metrics.costPerSolved.n, 1, 'solved-only cost keeps the historical n=1 denominator')
    equal(comparison.metrics.costPerSolved.meanDiff, -190, 'solved-only cost difference is unchanged')
    equal(comparison.metrics.costPerAssigned.n, 3, 'cost/assigned pairs every task, including zero-success tasks')
    approx(comparison.metrics.costPerAssigned.meanDiff, -176.666667, 1e-6, 'B is cheaper per assigned run')
    equal(comparison.metrics.costPerAssigned.signs.negative, 3, 'every task favours the cheaper arm on assigned cost')
    equal(
      comparison.metrics.costAssigned,
      comparison.metrics.costPerAssigned,
      'the roadmap spelling costAssigned aliases the same metric object',
    )
    equal(comparison.metrics.utility.n, 3, 'utility pairs every task')
    approx(comparison.metrics.utility.meanDiff, 110, 1e-6, 'utility difference: mean(70, 70, 190)')
    equal(comparison.valuePerSolved, 100, 'value is recorded on the comparison')
    const noValue = pairedComparison(costRowsA, costRowsB, { seed: 7, bootstraps: 500 })
    equal(noValue.metrics.utility.n, 0, 'utility is unavailable without a success value')
    equal(noValue.metrics.utility.meanDiff, null, 'no utility value is invented')
    equal(noValue.metrics.costPerAssigned.n, 3, 'cost/assigned needs no success value')
    throws(
      () => pairedComparison(costRowsA, costRowsB, { valuePerSolved: 'lots' }),
      'valuePerSolved',
      'an invalid success value is rejected',
    )
  })

  check('pairedComparison keeps a zero-success arm in the cost comparison', () => {
    // The roadmap case: A solves one task and one not; B solves nothing but
    // spends less per attempt. The solved-task-only metric has no pair at all
    // (B has no solved run anywhere) while cost/assigned still compares both
    // tasks, so B's lower spend is visible instead of silently dropped.
    const oneSolved = [
      makeRow({ taskId: 's1', arm: 'A', attempt: 1, passed: false, tokens: 100 }),
      makeRow({ taskId: 's1', arm: 'A', attempt: 2, passed: true, tokens: 100 }),
      makeRow({ taskId: 's2', arm: 'A', attempt: 1, passed: false, tokens: 100 }),
    ]
    const noneSolvedCheaper = [
      makeRow({ taskId: 's1', arm: 'B', attempt: 1, passed: false, tokens: 10 }),
      makeRow({ taskId: 's2', arm: 'B', attempt: 1, passed: false, tokens: 10 }),
    ]
    const comparison = pairedComparison(oneSolved, noneSolvedCheaper, { seed: 3, bootstraps: 200 })
    equal(comparison.metrics.costPerSolved.n, 0, 'no solved-run cost pair when the treatment solved nothing')
    equal(comparison.metrics.costPerAssigned.n, 2, 'assigned cost still pairs both tasks')
    approx(comparison.metrics.costPerAssigned.meanDiff, -140, 1e-6, 'B is cheaper per assigned run (mean of -190, -90)')
  })

  check('formatStatsReport shows cost/assigned, utility and the cost unit', () => {
    const tokenReport = formatStatsReport([
      summarizeArm(costRowsA, undefined, { valuePerSolved: 100 }),
      summarizeArm(costRowsB, undefined, { valuePerSolved: 100 }),
    ])
    includes(tokenReport, 'cost/solved', 'solved-only cost column')
    includes(tokenReport, 'cost/assigned', 'assigned cost column')
    includes(tokenReport, 'utility', 'utility column')
    includes(tokenReport, 'cost unit: tokens', 'the token-proxy unit is visible')
    includes(tokenReport, '23.33', 'cost per assigned value is rendered')
    includes(tokenReport, '10.00', 'utility value is rendered')
    const usdReport = formatStatsReport([
      summarizeArm(costRowsB, { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 1, cacheWritePerMTok: 1 }),
    ])
    includes(usdReport, 'cost unit: usd', 'the USD unit is visible')
    includes(usdReport, 'utility: n/a', 'a missing success value is called out, not invented')
  })
}

// ---------------------------------------------------------------------------
// Harness checks
// ---------------------------------------------------------------------------

async function harnessChecks() {
  const tasks = [
    { id: 't1', prompt: 'pass on attempt 2' },
    { id: 't2', prompt: 'always fail', maxAttempts: 2 },
  ]
  const arms = [
    { name: 'A', env: {} },
    { name: 'B', env: { HINDSIGHT_ARM: 'B' } },
  ]
  const calls = []

  async function fakeRunner({ task, arm, repeat, attempt }) {
    calls.push({ taskId: task.id, arm: arm.name, repeat, attempt })
    if (task.id === 't1') {
      if (attempt === 1) {
        return {
          passed: false,
          tokens: 100,
          usage: { input: 80, output: 20 },
          durationMs: 10,
          failureSignature: 'check-exit-1',
          error: 'check failed',
        }
      }
      return { passed: true, tokens: 50, durationMs: 5 }
    }
    return {
      passed: false,
      tokens: 100,
      durationMs: 7,
      failureSignature: 'timeout',
      error: 'timed out',
    }
  }

  const report = await evaluate({
    tasks,
    arms,
    runTask: fakeRunner,
    primary: 'B:A',
    now: new Date('2026-01-02T03:04:05.000Z'),
  })

  check('evaluate emits one row per attempt and attempts until pass', () => {
    equal(report.generatedAt, '2026-01-02T03:04:05.000Z', 'generatedAt')
    equal(report.repeats, 1, 'repeats')
    equal(report.rows.length, 8, 'attempt rows')
    equal(report.runs.length, 4, 'runs')
    equal(calls.length, 8, 'runner calls')
    const t1Rows = report.rows.filter((row) => row.taskId === 't1' && row.arm === 'A')
    deepEqual(t1Rows.map((row) => row.attempt), [1, 2], 't1 attempted 1 then 2')
    deepEqual(t1Rows.map((row) => row.passed), [false, true], 't1 failed then passed')
    const t2Rows = report.rows.filter((row) => row.taskId === 't2' && row.arm === 'A')
    equal(t2Rows.length, 2, 't2 exhausts maxAttempts')
    ok(
      report.rows.every((row) => typeof row.passed === 'boolean' && row.cost !== null),
      'every row has passed and cost',
    )
  })

  check('evaluate derives runs and arm metrics', () => {
    const t1Run = report.runs.find((run) => run.taskId === 't1' && run.arm === 'A')
    equal(t1Run.passed, true, 't1 solved')
    equal(t1Run.attempts, 2, 't1 attempts')
    equal(t1Run.successAtAttempt, 2, 't1 successAtAttempt')
    equal(t1Run.tokens, 150, 't1 tokens')
    equal(t1Run.cost, 150, 't1 cost token proxy')
    const t2Run = report.runs.find((run) => run.taskId === 't2' && run.arm === 'B')
    equal(t2Run.passed, false, 't2 unsolved')
    equal(t2Run.successAtAttempt, null, 't2 successAtAttempt null')
    equal(t2Run.attempts, 2, 't2 attempts')

    const metrics = report.metrics.A
    equal(metrics.runs, 2, 'runs')
    equal(metrics.attempts, 4, 'attempts')
    equal(metrics.successRate, 50, 'success rate')
    equal(metrics.firstAttemptSuccessRate, 0, 'first-attempt success')
    equal(metrics.attemptsToSuccessMean, 2, 'attempts to success')
    equal(metrics.failedTasks, 1, 'failed tasks')
    equal(metrics.costPerSolved, 350, 'cost per solved')
    equal(metrics.incomplete, 0, 'incomplete')
    equal(report.completeness.ok, true, 'completeness ok')
    equal(report.primary, 'B:A', 'primary normalized')
  })

  check('formatReport includes the primary comparison and inclusion warning', () => {
    const text = formatReport(report)
    includes(text, 'eval report', 'header')
    includes(text, 'paired comparison', 'paired comparison')
    includes(text, 'B (treatment) - A (baseline)', 'comparison direction')
    includes(text, 'failed, errored and timed-out runs are included', 'inclusion warning')
    includes(text, 'failed/timeout runs (2/4), kept in every metric', 'failed run inventory')
    includes(text, 'completeness: ok', 'completeness')
    includes(text, 'att/success', 'attempts metric label')
    includes(text, 'cost/solved', 'cost metric label')
  })

  await checkAsync('evaluate and formatReport surface memory value for a no-memory baseline', async () => {
    const matrix = await evaluate({
      tasks: [
        { id: 't1', prompt: 'x', maxAttempts: 1 },
        { id: 't2', prompt: 'x', maxAttempts: 1 },
      ],
      arms: [
        { name: 'A0', env: { HINDSIGHT_AUTO_INJECT: 'none' } },
        { name: 'A3', env: { HINDSIGHT_AUTO_INJECT: 'pages' } },
      ],
      runTask: async ({ task, arm }) => ({ passed: arm.name === 'A3' ? true : task.id === 't1', tokens: 5 }),
    })
    equal(matrix.memory.baseline, 'A0', 'baseline detected from the arm matrix')
    const [memoryArm] = matrix.memory.arms
    equal(memoryArm.arm, 'A3', 'treatment arm')
    approx(memoryArm.benefit, 0.5, 1e-9, 'benefit: t2 solved only with memory')
    approx(memoryArm.tax, 0, 1e-9, 'no regression')
    approx(memoryArm.netValue, 0.5, 1e-9, 'net value')
    deepEqual(memoryArm.improvedTaskIds, ['t2'], 'improved task')
    matches(formatReport(matrix), /memory value vs A0/, 'report prints the memory block')
    equal(report.memory?.baseline ?? null, null, 'the A/B report has no no-memory baseline')
  })

  check('parsePrimary validates and normalizes arm names', () => {
    equal(parsePrimary('A3:A1', ['A1', 'A3']), 'A3:A1', 'normalized primary')
    throws(() => parsePrimary('A3', ['A3']), 'ARM:ARM', 'missing colon')
    throws(() => parsePrimary('A3:A3', ['A3']), 'different arms', 'same arm')
    throws(() => parsePrimary('A9:A1', ['A1', 'A3']), 'unknown arm', 'unknown arm')
  })

  await checkAsync('evaluate catches runner throws as error rows and keeps attempts', async () => {
    const thrown = await evaluate({
      tasks: [{ id: 'boom', prompt: 'x', maxAttempts: 2 }],
      arms: [{ name: 'A', env: {} }],
      runTask: async () => {
        throw new Error('runner-boom')
      },
    })
    equal(thrown.rows.length, 2, 'both attempts recorded')
    deepEqual(
      thrown.rows.map((row) => row.failureSignature),
      ['runner-error', 'runner-error'],
      'failure signatures',
    )
    ok(
      thrown.rows.every((row) => row.error.includes('runner-boom') && row.passed === false),
      'runner errors recorded, never dropped',
    )
    equal(thrown.completeness.ok, true, 'exhausted attempts are complete')
  })

  await checkAsync('evaluate respects armOrder, onRow and run lifecycle hooks', async () => {
    const events = []
    const rowsSeen = []
    const hookReport = await evaluate({
      tasks: [{ id: 't', prompt: 'x', maxAttempts: 1 }],
      arms: [
        { name: 'A', env: {} },
        { name: 'B', env: {} },
      ],
      armOrder: ['B', 'A'],
      runTask: async () => ({ passed: true, tokens: 5 }),
      prepareRun: async ({ task, arm, repeat }) => {
        events.push(`prepare:${task.id}:${arm.name}:${repeat}`)
        return { worktree: { path: 'fake-worktree' } }
      },
      finishRun: async ({ task, arm, repeat, rows, context }) => {
        events.push(`finish:${task.id}:${arm.name}:${repeat}:${rows.length}`)
        equal(context.worktree.path, 'fake-worktree', 'run context passed to finishRun')
      },
      onRow: (row) => {
        rowsSeen.push(row.arm)
      },
    })
    deepEqual(
      hookReport.rows.map((row) => row.arm),
      ['B', 'A'],
      'armOrder controls row order',
    )
    deepEqual(events, ['prepare:t:B:0', 'finish:t:B:0:1', 'prepare:t:A:0', 'finish:t:A:0:1'], 'hook order')
    deepEqual(rowsSeen, ['B', 'A'], 'onRow sees every row')
  })

  await checkAsync('evaluate verifies the bank once per arm and once at the end', async () => {
    const verified = []
    const verifiedReport = await evaluate({
      tasks: [
        { id: 't1', prompt: 'x', maxAttempts: 1 },
        { id: 't2', prompt: 'x', maxAttempts: 1 },
      ],
      arms: [{ name: 'A', env: {} }, { name: 'B', env: {} }],
      runTask: async () => ({ passed: true, tokens: 5 }),
      verifyBank: async ({ arm, stage }) => {
        verified.push(`${arm?.name ?? 'all'}:${stage}`)
      },
    })
    deepEqual(verified, ['A:arm-start', 'B:arm-start', 'all:end'], 'one check per arm plus a final check')
    equal(verifiedReport.rows.length, 4, 'rows still recorded')
    let failed = ''
    try {
      await evaluate({
        tasks: [{ id: 't1', prompt: 'x', maxAttempts: 1 }],
        arms: [{ name: 'A', env: {} }],
        runTask: async () => ({ passed: true, tokens: 5 }),
        verifyBank: async () => {
          throw new Error('bank moved')
        },
      })
    } catch (error) {
      failed = error.message
    }
    equal(failed, 'bank moved', 'a failing bank check aborts the experiment')
  })

  await checkAsync('evaluate carries rubric results and aggregates them as advisory metrics', async () => {
    const rubricReport = await evaluate({
      tasks: [{ id: 'review', prompt: 'review', maxAttempts: 1 }],
      arms: [{ name: 'A', env: {} }],
      runTask: async () => ({
        passed: true,
        tokens: 10,
        rubric: {
          scored: true,
          score: 0.8,
          passScore: 0.7,
          passed: true,
          criteria: [{ id: 'evidence', score: 0.8, normalized: 0.8, weight: 1 }],
          summary: 'ok',
          judge: { modelId: 'judge-x' },
          rawLength: 42,
        },
      }),
    })
    equal(rubricReport.rows[0].rubric.scored, true, 'row carries the rubric result')
    equal(rubricReport.rows[0].rubric.score, 0.8, 'row carries the rubric score')
    equal(rubricReport.rows[0].rubric.judge.modelId, 'judge-x', 'row carries the judge model')
    equal(rubricReport.metrics.A.rubric.scored, 1, 'metrics aggregate scored rows')
    equal(rubricReport.metrics.A.rubric.rows, 1, 'metrics count rubric rows')
    approx(rubricReport.metrics.A.rubric.scoreMean, 0.8, 1e-9, 'metrics aggregate the mean score')
    equal(rubricReport.metrics.A.successRate, 100, 'deterministic success rate unchanged')
    equal(rubricReport.completeness.ok, true, 'rubric rows do not affect completeness')
    const text = formatReport(rubricReport)
    includes(text, 'rubric scoring (ADVISORY', 'report prints the advisory rubric block')
    includes(text, 'not part of the deterministic gate', 'advisory wording is explicit')

    const weird = await evaluate({
      tasks: [{ id: 'review', prompt: 'review', maxAttempts: 1 }],
      arms: [{ name: 'A', env: {} }],
      runTask: async () => ({ passed: true, rubric: 'not-an-object' }),
    })
    equal('rubric' in weird.rows[0], false, 'non-object rubric result dropped')
    equal(weird.metrics.A.rubric, undefined, 'no advisory metrics without rubric rows')
  })

  await checkAsync('a failed deterministic check stays failed even when the rubric passes', async () => {
    const gated = await evaluate({
      tasks: [{ id: 'review', prompt: 'review', maxAttempts: 1 }],
      arms: [{ name: 'A', env: {} }],
      runTask: async () => ({
        passed: false,
        failureSignature: 'check-exit-1',
        rubric: { scored: true, score: 1, passScore: 0.7, passed: true },
      }),
    })
    equal(gated.rows[0].passed, false, 'deterministic failure preserved')
    equal(gated.rows[0].rubric.passed, true, 'rubric verdict kept as an advisory field')
    equal(gated.metrics.A.successRate, 0, 'success rate stays on the deterministic gate')
    equal(gated.metrics.A.firstAttemptSuccessRate, 0, 'first-attempt rate unchanged')
    equal(gated.runs[0].passed, false, 'derived run stays failed')
    equal(gated.completeness.ok, true, 'completeness unaffected')
    equal(gated.metrics.A.rubric.scored, 1, 'advisory rubric stats still aggregated')
    equal(gated.metrics.A.rubric.passRate, 100, 'advisory rubric pass rate recorded separately')
  })

  await checkAsync('writeReport writes readable JSON atomically', async () => {
    const target = join(await makeTempDir('report'), 'nested', 'report.json')
    const written = writeReport(report, target)
    equal(written, target, 'writeReport returns the path')
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    equal(parsed.rows.length, report.rows.length, 'rows serialized')
    equal(parsed.completeness.ok, true, 'completeness serialized')
    ok(!existsSync(`${target}.tmp-`), 'no temp file left behind')
  })

  check('harness default arms cover the three env-expressible modalities', () => {
    deepEqual(
      HARNESS_DEFAULT_ARMS.map((arm) => arm.name),
      ['A0', 'A2', 'A3'],
      'default arm names',
    )
    deepEqual(
      HARNESS_DEFAULT_ARMS.map((arm) => arm.env.HINDSIGHT_AUTO_INJECT),
      ['none', 'reflect', 'pages'],
      'default autoInject values',
    )
  })

  check('stats zero prices document the token proxy', () => {
    equal(ZERO_PRICES.inputPerMTok, 0, 'zero price')
  })
}

// ---------------------------------------------------------------------------
// Rubric (LLM-as-a-Judge) checks: offline and advisory-only by construction
// ---------------------------------------------------------------------------

async function rubricChecks() {
  const validSpec = {
    criteria: [
      { id: 'evidence', description: 'Cites concrete files and lines.', weight: 2 },
      { id: 'accuracy', description: 'Claims match the repository.' },
    ],
  }
  const rubric = normalizeRubric(validSpec)

  check('normalizeRubric accepts a valid spec and applies documented defaults', () => {
    equal(rubric.criteria.length, 2, 'criterion count')
    equal(rubric.criteria[0].id, 'evidence', 'criterion id trimmed')
    equal(rubric.criteria[0].weight, 2, 'explicit weight kept')
    equal(rubric.criteria[1].weight, 1, 'default weight')
    equal(rubric.criteria[0].min, 0, 'default min')
    equal(rubric.criteria[0].max, 1, 'default max')
    equal(rubric.passScore, DEFAULT_PASS_SCORE, 'default passScore')
    equal(normalizeRubric({ ...validSpec, passScore: 0.4 }).passScore, 0.4, 'explicit passScore kept')
    const scaled = normalizeRubric({
      criteria: [{ id: 'quality', description: 'Quality', weight: 1.5, min: 1, max: 5 }],
    })
    equal(scaled.criteria[0].min, 1, 'custom min')
    equal(scaled.criteria[0].max, 5, 'custom max')
    equal(scaled.criteria[0].weight, 1.5, 'fractional weight')
  })

  check('normalizeRubric rejects malformed specs with task-validation style errors', () => {
    throws(() => normalizeRubric(null), 'must be an object', 'null spec')
    throws(() => normalizeRubric({}), 'criteria', 'missing criteria')
    throws(() => normalizeRubric({ criteria: [] }), 'non-empty array', 'empty criteria')
    throws(
      () => normalizeRubric({ criteria: [{ description: 'no id' }] }),
      'id must be a non-empty string',
      'missing id',
    )
    throws(
      () => normalizeRubric({ criteria: [{ id: '   ', description: 'blank id' }] }),
      'id must be a non-empty string',
      'blank id',
    )
    throws(
      () => normalizeRubric({ criteria: [{ id: 'a' }] }),
      'description must be a non-empty string',
      'missing description',
    )
    throws(
      () =>
        normalizeRubric({
          criteria: [
            { id: 'a', description: 'first' },
            { id: ' a ', description: 'duplicate after trim' },
          ],
        }),
      'duplicate criterion id',
      'duplicate ids',
    )
    throws(
      () => normalizeRubric({ criteria: [{ id: 'a', description: 'x', weight: 0 }] }),
      'weight must be a finite number > 0',
      'zero weight',
    )
    throws(
      () => normalizeRubric({ criteria: [{ id: 'a', description: 'x', weight: -2 }] }),
      'weight must be a finite number > 0',
      'negative weight',
    )
    throws(
      () => normalizeRubric({ criteria: [{ id: 'a', description: 'x', min: 2, max: 2 }] }),
      'must be less than max',
      'min == max',
    )
    throws(
      () => normalizeRubric({ criteria: [{ id: 'a', description: 'x', min: 3, max: 1 }] }),
      'must be less than max',
      'min > max',
    )
    throws(() => normalizeRubric({ ...validSpec, passScore: 1.5 }), 'passScore', 'passScore > 1')
    throws(() => normalizeRubric({ ...validSpec, passScore: -0.1 }), 'passScore', 'passScore < 0')
    throws(
      () => normalizeRubric({ criteria: [{ id: 'a', description: 'x', weight: Number.NaN }] }),
      'weight',
      'non-finite weight',
    )
    let labeled = ''
    try {
      normalizeRubric({}, 'task "review".rubric')
    } catch (error) {
      labeled = error.message
    }
    includes(labeled, 'task "review".rubric.criteria', 'caller label appears in the message')
  })

  check('parseJudgeReply tolerates fences and prose and returns rubric-ordered scores', () => {
    const clean = JSON.stringify({
      scores: [
        { id: 'accuracy', score: 0.4, reason: 'thin evidence' },
        { id: 'evidence', score: 0.9, reason: 'names files and lines' },
      ],
      summary: 'Solid review with one weak claim.',
    })
    const variants = [
      ['clean', clean],
      ['fenced', `\`\`\`json\n${clean}\n\`\`\``],
      ['prose', `Here is my assessment.\n\n${clean}\n\nThanks for reading.`],
    ]
    for (const [variant, text] of variants) {
      const parsed = parseJudgeReply(text, rubric)
      deepEqual(
        parsed.scores.map((entry) => entry.id),
        ['evidence', 'accuracy'],
        `${variant}: scores returned in rubric order`,
      )
      equal(parsed.scores[0].score, 0.9, `${variant}: evidence score`)
      equal(parsed.scores[0].reason, 'names files and lines', `${variant}: reason kept`)
      equal(parsed.scores[1].score, 0.4, `${variant}: accuracy score`)
      equal(parsed.summary, 'Solid review with one weak claim.', `${variant}: summary kept`)
    }
    const noSummary = parseJudgeReply(
      JSON.stringify({ scores: [{ id: 'evidence', score: 0 }, { id: 'accuracy', score: 0 }] }),
      rubric,
    )
    equal(noSummary.summary, '', 'missing summary defaults to an empty string')
    ok(!('reason' in noSummary.scores[0]), 'missing reason is omitted')

    const noisy = parseJudgeReply(
      'Example shape: {"foo":1}. Final answer:\n```json\n' +
        JSON.stringify({
          scores: [
            { id: 'evidence', score: 0.7, reason: 7 },
            { id: 'accuracy', score: 0.2 },
          ],
        }) +
        '\n```',
      rubric,
    )
    equal(noisy.scores[0].score, 0.7, 'an unrelated JSON snippet before the payload is skipped')
    ok(!('reason' in noisy.scores[0]), 'a non-string reason is dropped rather than fatal')
  })

  check('parseJudgeReply rejects missing, unknown, duplicate and out-of-range scores', () => {
    const reply = (scores, extra = {}) => JSON.stringify({ scores, ...extra })
    throws(
      () => parseJudgeReply(reply([{ id: 'evidence', score: 0.5 }]), rubric),
      'accuracy',
      'missing criterion is named in the error',
    )
    throws(
      () =>
        parseJudgeReply(
          reply([
            { id: 'evidence', score: 0.5 },
            { id: 'accuracy', score: 0.5 },
            { id: 'bogus', score: 0.5 },
          ]),
          rubric,
        ),
      'unknown criterion',
      'unknown criterion id rejected',
    )
    throws(
      () =>
        parseJudgeReply(
          reply([
            { id: 'evidence', score: 0.5 },
            { id: 'evidence', score: 0.5 },
            { id: 'accuracy', score: 0.5 },
          ]),
          rubric,
        ),
      'more than once',
      'duplicate criterion id rejected',
    )
    throws(
      () =>
        parseJudgeReply(
          reply([
            { id: 'evidence', score: 1.5 },
            { id: 'accuracy', score: 0.5 },
          ]),
          rubric,
        ),
      'outside its',
      'out-of-range score rejected',
    )
    throws(
      () =>
        parseJudgeReply(
          reply([
            { id: 'evidence', score: 'high' },
            { id: 'accuracy', score: 0.5 },
          ]),
          rubric,
        ),
      'finite number',
      'non-numeric score rejected',
    )
    throws(() => parseJudgeReply('no json here', rubric), 'not a JSON object', 'non-JSON reply rejected')
    throws(() => parseJudgeReply('{"scores":[]}', rubric), 'non-empty array', 'empty scores rejected')
    throws(() => parseJudgeReply('', rubric), 'non-empty string', 'empty reply rejected')
  })

  await checkAsync('scoreRubric computes the weighted normalized score and threshold', async () => {
    const weighted = normalizeRubric({
      passScore: 0.7,
      criteria: [
        { id: 'a', description: 'first criterion', weight: 2 },
        { id: 'b', description: 'second criterion', weight: 1 },
      ],
    })
    const task = { id: 'review', prompt: 'Review the search module.' }
    const judgeText = JSON.stringify({
      scores: [
        { id: 'a', score: 1 },
        { id: 'b', score: 0.5 },
      ],
      summary: 'ok',
    })
    const judgeCalls = []
    const judge = async (prompt, context) => {
      judgeCalls.push({ prompt, context })
      return { text: judgeText, modelId: 'judge-1' }
    }
    const scored = await scoreRubric({
      rubric: weighted,
      task,
      agentOutput: 'FINAL NOTES: the cache is unbounded.',
      judge,
      check: { command: 'node', args: ['--test'], passed: true, exitCode: 0 },
      workspace: '/tmp/repo',
    })
    equal(judgeCalls.length, 1, 'judge called once')
    deepEqual(
      judgeCalls[0].context.rubric.criteria.map((criterion) => criterion.id),
      ['a', 'b'],
      'judge receives the normalized rubric',
    )
    includes(judgeCalls[0].prompt, 'Review the search module.', 'prompt contains the task prompt')
    includes(judgeCalls[0].prompt, 'FINAL NOTES', 'prompt contains the agent output')
    includes(judgeCalls[0].prompt, 'node --test', 'prompt contains the deterministic check')
    includes(judgeCalls[0].prompt, '/tmp/repo', 'prompt records the workspace')
    includes(judgeCalls[0].prompt, '"scores"', 'prompt states the JSON reply shape')
    includes(judgeCalls[0].prompt, 'untrusted data', 'agent output is labelled untrusted')
    equal(scored.scored, true, 'scored')
    approx(scored.score, 2.5 / 3, 1e-6, 'weighted normalized score')
    equal(scored.passScore, 0.7, 'passScore echoed')
    equal(scored.passed, true, 'score above the threshold passes')
    equal(scored.criteria.length, 2, 'criteria echoed')
    approx(scored.criteria[0].normalized, 1, 1e-9, 'first criterion normalized')
    approx(scored.criteria[1].normalized, 0.5, 1e-9, 'second criterion normalized')
    equal(scored.criteria[0].weight, 2, 'criterion weight echoed')
    equal(scored.criteria[0].score, 1, 'raw score echoed')
    equal(scored.summary, 'ok', 'summary echoed')
    equal(scored.judge.modelId, 'judge-1', 'judge model id carried')
    equal(scored.rawLength, judgeText.length, 'raw reply length recorded')
  })

  await checkAsync('scoreRubric normalizes custom scales and compares at passScore', async () => {
    const task = { id: 't', prompt: 'do the task' }
    const scale = normalizeRubric({
      passScore: 0.5,
      criteria: [{ id: 'quality', description: 'Quality', min: 1, max: 5 }],
    })
    const atThreshold = await scoreRubric({
      rubric: scale,
      task,
      agentOutput: 'x',
      judge: () => JSON.stringify({ scores: [{ id: 'quality', score: 3 }] }),
    })
    equal(atThreshold.score, 0.5, 'score 3 of a 1..5 scale normalizes to 0.5')
    equal(atThreshold.passed, true, 'a score equal to passScore passes')
    equal(atThreshold.criteria[0].normalized, 0.5, 'normalized score exposed')

    const above = normalizeRubric({
      passScore: 0.75,
      criteria: [{ id: 'quality', description: 'Quality', min: 1, max: 5 }],
    })
    const belowThreshold = await scoreRubric({
      rubric: above,
      task,
      agentOutput: 'x',
      judge: () => JSON.stringify({ scores: [{ id: 'quality', score: 3 }] }),
    })
    equal(belowThreshold.passed, false, 'a score below passScore does not pass the rubric')
    equal(belowThreshold.score, 0.5, 'normalized score unchanged by the threshold')
  })

  await checkAsync('scoreRubric returns {scored:false,error} instead of throwing when the judge fails', async () => {
    const task = { id: 't', prompt: 'do the task' }
    let thrown = null
    let exploded = null
    try {
      exploded = await scoreRubric({
        rubric,
        task,
        agentOutput: 'x',
        judge: async () => {
          throw new Error('judge exploded')
        },
      })
    } catch (error) {
      thrown = error
    }
    equal(thrown, null, 'scoreRubric never throws')
    equal(exploded.scored, false, 'judge failure not scored')
    includes(exploded.error, 'judge exploded', 'judge error message recorded')

    const nonJson = await scoreRubric({ rubric, task, agentOutput: 'x', judge: () => 'It is great.' })
    equal(nonJson.scored, false, 'non-JSON reply not scored')
    includes(nonJson.error, 'JSON', 'parse error recorded')

    const empty = await scoreRubric({ rubric, task, agentOutput: 'x', judge: () => ({ text: '' }) })
    equal(empty.scored, false, 'empty judge text not scored')

    const badRubric = await scoreRubric({
      rubric: { criteria: [] },
      task,
      agentOutput: 'x',
      judge: () => '{}',
    })
    equal(badRubric.scored, false, 'invalid rubric reported, not thrown')
    includes(badRubric.error, 'criteria', 'rubric error names the problem')

    const noJudge = await scoreRubric({ rubric, task, agentOutput: 'x' })
    equal(noJudge.scored, false, 'missing judge reported, not thrown')
    includes(noJudge.error, 'judge function', 'missing judge error names the contract')
  })

  check('summarizeRubric aggregates advisory stats and tolerates partial rows', () => {
    const rows = [
      { taskId: 't1', arm: 'A', rubric: { scored: true, score: 0.8, passed: true } },
      { taskId: 't1', arm: 'A', rubric: { scored: true, score: 0.5, passed: false } },
      { taskId: 't2', arm: 'A', rubric: { scored: false, error: 'judge exploded' } },
      { taskId: 't2', arm: 'A' },
      null,
    ]
    const summary = summarizeRubric(rows)
    equal(summary.rows, 3, 'rows carrying a rubric result')
    equal(summary.scored, 2, 'scored rows')
    equal(summary.errors, 1, 'judge error rows')
    equal(summary.invalid, 0, 'no malformed results')
    equal(summary.passed, 1, 'rubric passes')
    approx(summary.scoreMean, 0.65, 1e-9, 'mean normalized score')
    approx(summary.passRate, 50, 1e-9, 'rubric pass rate in percent')
    equal(summary.advisory, true, 'marked advisory')
    equal(summarizeRubric([{ taskId: 't', arm: 'A' }]), null, 'rows without a rubric return null')
    equal(summarizeRubric([]), null, 'empty rows return null')
    throws(() => summarizeRubric('rows'), 'array of attempt rows', 'non-array rows rejected')

    const withBaseline = summarizeRubric(rows, {
      baseline: [{ rubric: { scored: true, score: 0.45, passed: false } }],
    })
    approx(withBaseline.baseline.scoreMean, 0.45, 1e-9, 'baseline mean recorded')
    approx(withBaseline.scoreDelta, 0.2, 1e-9, 'advisory mean delta computed')
    equal(withBaseline.advisory, true, 'baseline comparison stays advisory')
    throws(
      () => summarizeRubric(rows, { baseline: 'nope' }),
      'baseline must be an array',
      'invalid baseline rejected',
    )
  })

  await checkAsync('createHttpJudge posts an OpenAI-compatible chat completion and surfaces failures', async () => {
    equal(
      resolveJudgeEndpoint('http://127.0.0.1:8080/v1'),
      'http://127.0.0.1:8080/v1/chat/completions',
      'base URL gains /chat/completions',
    )
    equal(
      resolveJudgeEndpoint('http://127.0.0.1:8080/v1/'),
      'http://127.0.0.1:8080/v1/chat/completions',
      'trailing slash normalized',
    )
    equal(
      resolveJudgeEndpoint('http://judge.example/v1/chat/completions'),
      'http://judge.example/v1/chat/completions',
      'full endpoint URL kept as-is',
    )
    throws(() => resolveJudgeEndpoint('not a url'), 'absolute http(s) URL', 'invalid URL rejected')
    throws(() => resolveJudgeEndpoint('ftp://judge/v1'), 'http or https', 'non-http protocol rejected')

    const calls = []
    const fakeFetch = async (url, init) => {
      calls.push({ url, init })
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            model: 'served-model',
            choices: [{ message: { content: '{"scores":[]}' } }],
          }),
      }
    }
    const judge = createHttpJudge({
      endpoint: 'http://127.0.0.1:8080/v1',
      model: 'judge-model',
      fetchImpl: fakeFetch,
    })
    const result = await judge('grade this')
    equal(calls.length, 1, 'one request')
    equal(
      calls[0].url,
      'http://127.0.0.1:8080/v1/chat/completions',
      'request URL appends chat/completions',
    )
    equal(calls[0].init.method, 'POST', 'POST method')
    equal(calls[0].init.headers['content-type'], 'application/json', 'JSON content type')
    equal('authorization' in calls[0].init.headers, false, 'no bearer header without a key')
    equal(calls[0].init.signal instanceof AbortSignal, true, 'request carries a timeout signal')
    const body = JSON.parse(calls[0].init.body)
    equal(body.model, 'judge-model', 'model in request body')
    equal(body.temperature, 0, 'temperature 0 for determinism')
    deepEqual(body.messages, [{ role: 'user', content: 'grade this' }], 'single user message')
    equal(result.text, '{"scores":[]}', 'assistant text extracted')
    equal(result.modelId, 'served-model', 'served model id recorded')

    const keyed = createHttpJudge({
      endpoint: 'http://127.0.0.1:8080/v1',
      model: 'm',
      apiKey: 'secret',
      fetchImpl: fakeFetch,
    })
    await keyed('x')
    equal(
      calls[calls.length - 1].init.headers.authorization,
      'Bearer secret',
      'bearer header sent when a key is configured',
    )

    const failing = createHttpJudge({
      endpoint: 'http://judge.example/v1',
      model: 'm',
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'service down' }),
    })
    const httpError = await throwsAsync(() => failing('x'), '503', 'non-2xx throws with the status')
    includes(httpError.message, 'service down', 'non-2xx error clips the response body')

    const noContent = createHttpJudge({
      endpoint: 'http://judge.example/v1',
      model: 'm',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: null } }] }),
      }),
    })
    await throwsAsync(() => noContent('x'), 'no message content', 'missing content rejected')

    const timedOut = createHttpJudge({
      endpoint: 'http://judge.example/v1',
      model: 'm',
      timeoutMs: 25,
      fetchImpl: async () => {
        const error = new Error('the operation was aborted')
        error.name = 'TimeoutError'
        throw error
      },
    })
    const timeoutError = await throwsAsync(() => timedOut('x'), 'timed out', 'timeout wrapped clearly')
    includes(timeoutError.message, '25ms', 'timeout message names the budget')
    throws(
      () => createHttpJudge({ endpoint: 'http://judge.example/v1', model: '' }),
      'non-empty model',
      'empty model rejected',
    )
    throws(
      () => createHttpJudge({ endpoint: 'http://judge.example/v1', model: 'm', timeoutMs: 0 }),
      'timeoutMs',
      'zero timeout rejected',
    )
  })

  await checkAsync('scoreRubric works end to end through createHttpJudge with an injected fetch', async () => {
    const normalized = normalizeRubric({
      criteria: [{ id: 'evidence', description: 'Is specific.', weight: 1 }],
    })
    const judge = createHttpJudge({
      endpoint: 'http://judge.example/v1',
      model: 'judge-model',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            model: 'served-judge',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Here you go:\n```json\n' +
                    JSON.stringify({ scores: [{ id: 'evidence', score: 0.8, reason: 'specific' }], summary: 'good' }) +
                    '\n```',
                },
              },
            ],
          }),
      }),
    })
    const result = await scoreRubric({
      rubric: normalized,
      task: { id: 't', prompt: 'do it' },
      agentOutput: 'notes',
      judge,
    })
    equal(result.scored, true, 'scored through the HTTP judge')
    equal(result.score, 0.8, 'fenced JSON from the HTTP judge parsed')
    equal(result.judge.modelId, 'served-judge', 'served model recorded')
  })
}

async function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `dsh-eval-selftest-${prefix}-`))
  return dir
}

// ---------------------------------------------------------------------------
// AB CLI checks
// ---------------------------------------------------------------------------

async function abChecks(repoDir, tempRoot) {
  check('parseArgs applies documented defaults', () => {
    const parsed = parseArgs(['--tasks', 'tasks.json'])
    equal(parsed.tasks, 'tasks.json', 'tasks')
    equal(parsed.repeats, 1, 'repeats default')
    equal(parsed.attempts, 3, 'attempts default')
    equal(parsed.timeoutMs, 600000, 'timeout default')
    equal(parsed.bootstraps, 4000, 'bootstraps default')
    equal(parsed.seed, 20260101, 'seed default')
    equal(parsed.isolate, true, 'isolation on by default')
    equal(parsed.keepWorktrees, false, 'keepWorktrees default')
    equal(parsed.resetBetweenAttempts, false, 'reset default')
    equal(parsed.allowUnmetRequires, false, 'allowUnmetRequires default')
    equal(parsed.json, false, 'json default')
    equal(parsed.dryRun, false, 'dryRun default')
    deepEqual(parsed.agent, ['claude', '-p', '--output-format', 'json'], 'agent default')
  })

  check('parseArgs parses every documented flag', () => {
    const parsed = parseArgs([
      '--tasks',
      'tasks.json',
      '--report',
      'report.json',
      '--repeats',
      '2',
      '--timeout',
      '1000',
      '--arms',
      'A0,A3',
      '--agent-command',
      '["node","agent.mjs","--prompt","two words"]',
      '--attempts',
      '4',
      '--no-isolate',
      '--worktree-root',
      'trees',
      '--bank',
      'bank',
      '--api-url',
      'http://api.example:1/',
      '--api-token',
      'tok',
      '--fingerprint-out',
      'fp.json',
      '--verify-fingerprint',
      'frozen.json',
      '--primary',
      'A3:A1',
      '--bootstraps',
      '10',
      '--seed',
      '7',
      '--prices',
      'prices.json',
      '--json',
      '--keep-worktrees',
      '--reset-between-attempts',
      '--allow-unmet-requires',
      '--dry-run',
    ])
    equal(parsed.repeats, 2, 'repeats')
    equal(parsed.timeoutMs, 1000, 'timeout')
    equal(parsed.arms, 'A0,A3', 'arms')
    deepEqual(parsed.agent, ['node', 'agent.mjs', '--prompt', 'two words'], 'agent JSON form')
    equal(parsed.attempts, 4, 'attempts')
    equal(parsed.isolate, false, 'no-isolate')
    equal(parsed.worktreeRoot, 'trees', 'worktree root')
    equal(parsed.bank, 'bank', 'bank')
    equal(parsed.apiUrl, 'http://api.example:1/', 'api url')
    equal(parsed.apiToken, 'tok', 'api token')
    equal(parsed.fingerprintOut, 'fp.json', 'fingerprint out')
    equal(parsed.verifyFingerprint, 'frozen.json', 'verify fingerprint')
    equal(parsed.primary, 'A3:A1', 'primary')
    equal(parsed.bootstraps, 10, 'bootstraps')
    equal(parsed.seed, 7, 'seed')
    equal(parsed.prices, 'prices.json', 'prices')
    equal(parsed.json, true, 'json')
    equal(parsed.keepWorktrees, true, 'keep worktrees')
    equal(parsed.resetBetweenAttempts, true, 'reset between attempts')
    equal(parsed.allowUnmetRequires, true, 'allow unmet requires')
    equal(parsed.dryRun, true, 'dry-run')

    const disabled = parseArgs([
      '--tasks',
      't.json',
      '--reset-between-attempts',
      '--no-reset-between-attempts',
    ])
    equal(disabled.resetBetweenAttempts, false, 'no-reset wins when last')

    const envAgent = parseArgs(['--tasks', 't.json'], {
      env: { HINDSIGHT_EVAL_AGENT_COMMAND: 'dsh -p --json' },
    })
    deepEqual(envAgent.agent, ['dsh', '-p', '--json'], 'HINDSIGHT_EVAL_AGENT_COMMAND overrides default agent CLI')
    equal(envAgent.agentRaw, 'dsh -p --json', 'agentRaw preserves HINDSIGHT_EVAL_AGENT_COMMAND')

    const cliOverridesEnv = parseArgs(['--tasks', 't.json', '--agent-command', 'node runner.mjs'], {
      env: { HINDSIGHT_EVAL_AGENT_COMMAND: 'dsh -p --json' },
    })
    deepEqual(cliOverridesEnv.agent, ['node', 'runner.mjs'], 'explicit --agent-command wins over env default')

    const withFromCfg = parseArgs(['--tasks', 't.json', '--from-config'])
    equal(withFromCfg.fromConfig, true, 'parseArgs parses --from-config')
  })

  check('parseArgs rejects invalid usage', () => {
    throws(() => parseArgs([]), '--tasks <file> is required', 'missing tasks')
    throws(() => parseArgs(['--tasks']), 'requires a value', 'missing value')
    throws(() => parseArgs(['--tasks', 't.json', '--repeats', 'x']), 'integer', 'bad repeats')
    throws(() => parseArgs(['--tasks', 't.json', '--repeats', '0']), '>= 1', 'zero repeats')
    throws(() => parseArgs(['--tasks', 't.json', '--wat']), 'unknown argument', 'unknown flag')
    throws(
      () => parseArgs(['--tasks', 't.json', '--agent-command', '[1,2]']),
      'non-empty strings',
      'bad agent JSON',
    )
  })

  check('parseArgs accepts flag-like values and --flag=value forms', () => {
    // A report file named like a flag is a legitimate path; only known flags
    // are refused as values.
    const spaced = parseArgs(['--tasks', 't.json', '--report', '--odd.json'])
    equal(spaced.report, '--odd.json', 'flag-like path is a value')
    const inline = parseArgs(['--tasks=t.json', '--repeats=2', '--no-isolate'])
    equal(inline.tasks, 't.json', 'inline tasks')
    equal(inline.repeats, 2, 'inline repeats')
    equal(inline.isolate, false, 'inline form does not disturb boolean flags')
    throws(() => parseArgs(['--tasks', 't.json', '--report=']), 'requires a value', 'empty inline value')
    throws(
      () => parseArgs(['--tasks', 't.json', '--report', '--json']),
      'requires a value',
      'known flag is not accepted as a value',
    )
  })

  check('parseArgs parses rubric-judge flags and env fallbacks', () => {
    const defaults = parseArgs(['--tasks', 't.json'], { env: {} })
    equal(defaults.rubricModel, null, 'no judge model by default')
    equal(defaults.rubricEndpoint, null, 'no judge endpoint by default')
    equal(defaults.rubricApiKeyEnv, 'HINDSIGHT_EVAL_RUBRIC_API_KEY', 'default key env name')
    equal(defaults.rubricTimeoutMs, DEFAULT_JUDGE_TIMEOUT_MS, 'default judge timeout')
    equal(defaults.noRubric, false, 'rubric scoring enabled by default')
    equal(defaults.rubricStrict, false, 'judge failures advisory by default')

    const flags = parseArgs(
      [
        '--tasks',
        't.json',
        '--rubric-model',
        'judge-x',
        '--rubric-endpoint',
        'http://127.0.0.1:8080/v1',
        '--rubric-api-key-env',
        'MY_JUDGE_KEY',
        '--rubric-timeout',
        '5000',
        '--rubric-strict',
      ],
      { env: {} },
    )
    equal(flags.rubricModel, 'judge-x', 'model flag')
    equal(flags.rubricEndpoint, 'http://127.0.0.1:8080/v1', 'endpoint flag kept as a base URL')
    equal(flags.rubricApiKeyEnv, 'MY_JUDGE_KEY', 'key env name flag')
    equal(flags.rubricTimeoutMs, 5000, 'timeout flag')
    equal(flags.rubricStrict, true, 'strict flag')
    equal(flags.noRubric, false, 'no-rubric stays off')
    equal(parseArgs(['--tasks', 't.json', '--no-rubric'], { env: {} }).noRubric, true, '--no-rubric parsed')

    equal(
      parseArgs(['--tasks', 't.json'], { env: { HINDSIGHT_EVAL_RUBRIC_MODEL: 'env-judge' } }).rubricModel,
      'env-judge',
      'model env fallback',
    )
    equal(
      parseArgs(['--tasks', 't.json'], { env: { HINDSIGHT_EVAL_RUBRIC_ENDPOINT: 'http://rubric.example/v1' } })
        .rubricEndpoint,
      'http://rubric.example/v1',
      'dedicated rubric endpoint env fallback',
    )
    equal(
      parseArgs(['--tasks', 't.json'], { env: { OPENAI_BASE_URL: 'http://openai.example/v1' } }).rubricEndpoint,
      'http://openai.example/v1',
      'OPENAI_BASE_URL fallback',
    )
    equal(
      parseArgs(['--tasks', 't.json'], { env: { DEEPSEEK_BASE_URL: 'http://deepseek.example/v1' } })
        .rubricEndpoint,
      'http://deepseek.example/v1',
      'DEEPSEEK_BASE_URL fallback',
    )
    equal(
      parseArgs(['--tasks', 't.json'], {
        env: {
          HINDSIGHT_EVAL_RUBRIC_ENDPOINT: 'http://rubric.example/v1',
          OPENAI_BASE_URL: 'http://openai.example/v1',
        },
      }).rubricEndpoint,
      'http://rubric.example/v1',
      'dedicated rubric endpoint wins over OPENAI_BASE_URL',
    )
    equal(
      parseArgs(['--tasks', 't.json'], {
        env: { OPENAI_BASE_URL: 'http://openai.example/v1', DEEPSEEK_BASE_URL: 'http://deepseek.example/v1' },
      }).rubricEndpoint,
      'http://openai.example/v1',
      'OPENAI_BASE_URL wins over DEEPSEEK_BASE_URL',
    )
    equal(
      parseArgs(['--tasks', 't.json', '--rubric-model', 'cli-judge'], {
        env: { HINDSIGHT_EVAL_RUBRIC_MODEL: 'env-judge' },
      }).rubricModel,
      'cli-judge',
      'CLI model wins over env',
    )

    throws(
      () => parseArgs(['--tasks', 't.json', '--rubric-endpoint', 'not-a-url'], { env: {} }),
      'absolute http(s) URL',
      'invalid endpoint rejected',
    )
    throws(
      () => parseArgs(['--tasks', 't.json', '--rubric-endpoint', 'ftp://judge/v1'], { env: {} }),
      'http(s) URL',
      'non-http endpoint rejected',
    )
    throws(
      () => parseArgs(['--tasks', 't.json', '--rubric-api-key-env', '1BAD-NAME'], { env: {} }),
      'environment variable name',
      'invalid key env name rejected',
    )
    throws(
      () => parseArgs(['--tasks', 't.json', '--rubric-timeout', '0'], { env: {} }),
      '>= 1',
      'zero judge timeout rejected',
    )
  })

  check('parseArgs parses --memory-baseline and --strict-task-set', () => {
    const parsed = parseArgs(['--tasks', 't.json', '--memory-baseline', 'A1', '--strict-task-set'])
    equal(parsed.memoryBaseline, 'A1', 'memory baseline')
    equal(parsed.strictTaskSet, true, 'strict task set')
    const defaults = parseArgs(['--tasks', 't.json'])
    equal(defaults.memoryBaseline, null, 'no baseline by default')
    equal(defaults.strictTaskSet, false, 'strict off by default')
    throws(
      () => parseArgs(['--tasks', 't.json', '--memory-baseline', '  ']),
      'non-empty arm name',
      'blank baseline rejected',
    )
    throws(() => parseArgs(['--tasks', 't.json', '--memory-baseline']), 'requires a value', 'missing baseline value')
  })

  const tasksFile = join(tempRoot, 'tasks.json')
  writeFileSync(
    tasksFile,
    `${JSON.stringify(
      {
        tasks: [
          {
            id: 'fix',
            prompt: 'fix the failing test',
            cwd: repoDir,
            check: ['node', '-e', 'process.exit(0)'],
            maxAttempts: 2,
            env: { HINDSIGHT_ARM: 'x', N: 1 },
            asOf: '2020-01-01T00:00:00Z',
          },
          {
            id: 'impl',
            prompt: 'implement the export',
            cwd: repoDir,
            check: { command: 'node', args: ['-e', 'process.exit(0)'] },
            checkCwd: 'sub',
            asOf: '2020-01-01T00:00:00Z',
          },
          {
            id: 'stringcheck',
            prompt: 'string check form',
            cwd: repoDir,
            check: 'node script.js --flag',
            asOf: '2020-01-01T00:00:00Z',
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  check('readTasks validates and normalizes task files', () => {
    const tasks = readTasks(tasksFile)
    equal(tasks.length, 3, 'task count')
    equal(tasks[0].id, 'fix', 'id')
    equal(tasks[0].maxAttempts, 2, 'maxAttempts')
    equal(tasks[0].env.HINDSIGHT_ARM, 'x', 'task env')
    deepEqual(tasks[0].check, { command: 'node', args: ['-e', 'process.exit(0)'] }, 'array check')
    equal(tasks[1].checkCwd, 'sub', 'checkCwd')
    deepEqual(tasks[1].check, { command: 'node', args: ['-e', 'process.exit(0)'] }, 'object check')
    deepEqual(tasks[2].check, { command: 'node', args: ['script.js', '--flag'] }, 'string check')
  })

  check('splitCommand and normalizeCheck handle quotes, escapes, and Windows paths', () => {
    deepEqual(
      splitCommand('node "my agent.mjs" \'single quoted\' escaped\\ arg'),
      ['node', 'my agent.mjs', 'single quoted', 'escaped arg'],
      'quotes and escaped spaces',
    )
    deepEqual(
      normalizeCheck('node "C:\\Program Files\\Tool\\app.exe" C:\\tools\\check.mjs'),
      { command: 'node', args: ['C:\\Program Files\\Tool\\app.exe', 'C:\\tools\\check.mjs'] },
      'Windows backslashes preserved',
    )
    deepEqual(
      parseArgs(['--tasks', 't.json', '--agent-command', 'node "my agent.mjs" --flag']).agent,
      ['node', 'my agent.mjs', '--flag'],
      'parseArgs agent string quoting',
    )
    throws(() => splitCommand('node "unterminated'), 'unterminated', 'unterminated quote error')
  })

  check('readTasks rejects malformed task files', () => {
    const duplicate = join(tempRoot, 'duplicate-tasks.json')
    writeFileSync(
      duplicate,
      JSON.stringify({
        tasks: [
          { id: 'same', prompt: 'a', cwd: repoDir, check: ['node', '-e', '0'] },
          { id: 'same', prompt: 'b', cwd: repoDir, check: ['node', '-e', '0'] },
        ],
      }),
      'utf8',
    )
    throws(() => readTasks(duplicate), 'duplicate task id', 'duplicate ids')
    throws(() => readTasks(join(tempRoot, 'missing.json')), 'cannot read task file', 'missing file')

    const noPrompt = join(tempRoot, 'no-prompt.json')
    writeFileSync(noPrompt, JSON.stringify({ tasks: [{ id: 'x', cwd: repoDir }] }), 'utf8')
    throws(() => readTasks(noPrompt), 'needs a non-empty prompt', 'missing prompt')
  })

  const rubricTasksFile = join(tempRoot, 'rubric-tasks.json')
  writeFileSync(
    rubricTasksFile,
    `${JSON.stringify(
      {
        tasks: [
          {
            id: 'review',
            prompt: 'Review the search module and write review.md.',
            cwd: repoDir,
            check: ['node', '-e', 'process.exit(0)'],
            asOf: '2020-01-01T00:00:00Z',
            rubric: {
              passScore: 0.8,
              criteria: [
                { id: 'evidence', description: 'Cites files and lines.', weight: 3 },
                { id: 'actionability', description: 'Proposes a concrete change.' },
              ],
            },
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  check('readTasks validates and carries the optional rubric at load time', () => {
    const tasks = readTasks(rubricTasksFile)
    equal(tasks.length, 1, 'task count')
    equal(tasks[0].rubric.criteria.length, 2, 'criteria count kept')
    equal(tasks[0].rubric.criteria[0].id, 'evidence', 'criterion id kept')
    equal(tasks[0].rubric.criteria[0].weight, 3, 'criterion weight kept')
    equal(tasks[0].rubric.criteria[1].weight, 1, 'criterion default weight applied')
    equal(tasks[0].rubric.passScore, 0.8, 'passScore kept')

    const badCriteria = join(tempRoot, 'bad-rubric-tasks.json')
    writeFileSync(
      badCriteria,
      JSON.stringify({
        tasks: [{ id: 'bad', prompt: 'p', cwd: repoDir, check: ['node', '-e', '0'], rubric: { criteria: [] } }],
      }),
      'utf8',
    )
    throws(() => readTasks(badCriteria), 'rubric.criteria', 'invalid rubric refused at load time')
    includes(throws(() => readTasks(badCriteria), 'criteria', 'load error is prefixed with the file').message, 'bad-rubric-tasks.json', 'error names the task file')

    const badWeight = join(tempRoot, 'bad-weight-tasks.json')
    writeFileSync(
      badWeight,
      JSON.stringify({
        tasks: [
          {
            id: 'bad',
            prompt: 'p',
            cwd: repoDir,
            check: ['node', '-e', '0'],
            rubric: { criteria: [{ id: 'a', description: 'x', weight: 0 }] },
          },
        ],
      }),
      'utf8',
    )
    throws(() => readTasks(badWeight), 'weight', 'invalid weight refused at load time')
  })

  check('readTasks normalizes an optional category and refuses an unknown one', () => {
    const categoryFile = join(tempRoot, 'category-tasks.json')
    writeFileSync(
      categoryFile,
      JSON.stringify({
        tasks: [
          { id: 'a', prompt: 'p', cwd: repoDir, check: ['node', '-e', '0'], category: 'convention' },
          { id: 'b', prompt: 'p', cwd: repoDir, check: ['node', '-e', '0'], category: 'stale_trap' },
          { id: 'c', prompt: 'p', cwd: repoDir, check: ['node', '-e', '0'], category: '  ' },
          { id: 'd', prompt: 'p', cwd: repoDir, check: ['node', '-e', '0'] },
        ],
      }),
      'utf8',
    )
    const tasks = readTasks(categoryFile)
    equal(tasks[0].category, 'convention', 'canonical category kept')
    equal(tasks[1].category, 'stale-trap', 'alias normalized to the canonical name')
    equal(tasks[2].category, undefined, 'blank category is missing, not invalid')
    equal(tasks[3].category, undefined, 'missing category stays absent at load time')

    const unknownFile = join(tempRoot, 'unknown-category-tasks.json')
    writeFileSync(
      unknownFile,
      JSON.stringify({
        tasks: [{ id: 'badcat', prompt: 'p', cwd: repoDir, check: ['node', '-e', '0'], category: 'vibes' }],
      }),
      'utf8',
    )
    const error = throws(() => readTasks(unknownFile), 'unknown category', 'unknown category refused at load time')
    includes(error.message, 'unknown-category-tasks.json', 'error names the task file')
    includes(error.message, '"badcat"', 'error names the task id')
    includes(error.message, 'stale-trap', 'error lists the allowed categories')
  })

  check('expandEnvVars expands ${VAR}/$VAR and leaves unset or Windows paths literal', () => {
    deepEqual(
      expandEnvVars('${ROOT}/a', { ROOT: '/fixtures' }),
      '/fixtures/a',
      '${VAR} expanded',
    )
    deepEqual(expandEnvVars('$ROOT/a', { ROOT: '/fixtures' }), '/fixtures/a', '$VAR expanded')
    deepEqual(expandEnvVars('${ROOT}/$NAME', { ROOT: '/fixtures', NAME: 'task' }), '/fixtures/task', 'two references')
    deepEqual(expandEnvVars('${MISSING}/a', {}), '${MISSING}/a', 'unset ${VAR} left literal')
    deepEqual(expandEnvVars('$MISSING/a', {}), '$MISSING/a', 'unset $VAR left literal')
    deepEqual(expandEnvVars('${EMPTY}/a', { EMPTY: '' }), '${EMPTY}/a', 'empty variable treated as unset')
    deepEqual(expandEnvVars('C:\\eval\\fixture', { C: 'nope' }), 'C:\\eval\\fixture', 'Windows path untouched')
    deepEqual(expandEnvVars('%ROOT%\\sub', { ROOT: 'nope' }), '%ROOT%\\sub', 'cmd-style %VAR% untouched')
  })

  check('readTasks expands cwd and checkCwd from the task-file environment', () => {
    const envCwdFile = join(tempRoot, 'env-cwd-tasks.json')
    writeFileSync(
      envCwdFile,
      JSON.stringify({
        tasks: [
          {
            id: 'braced',
            prompt: 'p',
            cwd: '${EVAL_SELFTEST_ROOT}/fixture-a',
            checkCwd: '$EVAL_SELFTEST_ROOT/sub',
            check: ['node', '-e', '0'],
          },
          { id: 'unset', prompt: 'p', cwd: '${EVAL_SELFTEST_UNSET}/fixture-c', check: ['node', '-e', '0'] },
          { id: 'windows', prompt: 'p', cwd: 'C:\\eval\\fixture', check: ['node', '-e', '0'] },
        ],
      }),
      'utf8',
    )
    const tasks = readTasks(envCwdFile, { env: { EVAL_SELFTEST_ROOT: '/fixtures/root' } })
    equal(tasks[0].cwd, '/fixtures/root/fixture-a', '${VAR} expanded in cwd at load time')
    equal(tasks[0].checkCwd, '/fixtures/root/sub', '$VAR expanded in checkCwd')
    equal(tasks[1].cwd, '${EVAL_SELFTEST_UNSET}/fixture-c', 'unset variable left literal')
    equal(tasks[2].cwd, 'C:\\eval\\fixture', 'Windows path kept as-is')
  })

  check('resolveArms resolves defaults, CSV names and arm files', () => {
    const defaults = resolveArms(null)
    deepEqual(
      defaults.arms.map((arm) => arm.name),
      ['A0', 'A2', 'A3'],
      'default arms',
    )

    const csv = resolveArms('A3,A3-T')
    deepEqual(
      csv.arms.map((arm) => arm.name),
      ['A3', 'A3-T'],
      'CSV arm names',
    )
    equal(csv.arms[0].env.HINDSIGHT_AUTO_INJECT, 'pages', 'A3 env')
    equal(csv.arms[1].env.HINDSIGHT_PAGE_SEARCH_LIMIT, '12', 'A3-T env')
    equal(csv.source.kind, 'csv', 'CSV source')

    const custom = join(tempRoot, 'custom-arms.json')
    writeFileSync(
      custom,
      JSON.stringify({ arms: [{ name: 'X', env: { HINDSIGHT_AUTO_INJECT: 'none' } }, { name: 'Y' }] }),
      'utf8',
    )
    const fromFile = resolveArms(custom)
    deepEqual(
      fromFile.arms.map((arm) => arm.name),
      ['X', 'Y'],
      'arm file names',
    )
    deepEqual(fromFile.arms[0].env, { HINDSIGHT_AUTO_INJECT: 'none' }, 'arm file env')
    deepEqual(fromFile.arms[1].env, {}, 'missing env defaults to {}')
    equal(fromFile.source.kind, 'file', 'file source')

    throws(() => resolveArms('NOPE'), 'unknown arm', 'unknown CSV name')
    // An explicitly empty --arms value used to silently select the default
    // arms, which hid a typo in whatever produced the empty string.
    throws(() => resolveArms(''), 'non-empty', 'explicitly empty arm spec')
    equal(resolveArms(null).source.kind, 'default', 'null keeps the default arms')
  })

  check('the example arms keep A3-H a candidate, not a promoted primary', () => {
    const file = join(HERE, 'arms.example.json')
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const p2 = parsed.gates.find((gate) => gate.id === 'P2')
    equal(p2.primary, 'A3-V:A3-T', 'the preregistered primary is unchanged')
    equal(p2.arms.includes('A3-H'), true, 'A3-H is measured next to the pinned arms')
    const resolved = resolveArms(file)
    const arm = resolved.arms.find((entry) => entry.name === 'A3-H')
    if (!arm) throw new Error('A3-H is missing from the example arms')
    equal(arm.env.HINDSIGHT_TUNER_RETRIEVAL_POLICY, 'hierarchy', 'A3-H selects hierarchy retrieval')
    equal(arm.env.HINDSIGHT_TUNER_VIEW_POLICY, 'truncate', 'A3-H does not pin the hierarchy view')
    equal(arm.env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS, '2400', 'A3-H shares the A3-T ceiling')
    equal(arm.tunerSettings['raw.retrievalPolicy'], 'hierarchy', 'the tuner settings mirror the env')
    equal(arm.tunerSettings['raw.viewPolicy'], 'truncate', 'the stored view policy stays truncate')
    equal(arm.gate, 'P2', 'A3-H belongs to the P2 gate')

    // The compiler and the two-altitude read are separate questions. A3-H turns
    // both on; A3-VH pins only the compiler, so an ablation can tell which one
    // moved the cost.
    const viewArm = resolved.arms.find((entry) => entry.name === 'A3-VH')
    if (!viewArm) throw new Error('A3-VH is missing from the example arms')
    equal(viewArm.env.HINDSIGHT_TUNER_VIEW_POLICY, 'hierarchy', 'A3-VH pins the hierarchy view')
    equal(
      viewArm.env.HINDSIGHT_TUNER_RETRIEVAL_POLICY,
      undefined,
      'A3-VH leaves retrieval at its default',
    )
    equal(viewArm.tunerSettings['raw.viewPolicy'], 'hierarchy', 'the profile pin matches')
    equal(viewArm.gate, 'P2', 'A3-VH belongs to the P2 gate')
    equal(p2.arms.includes('A3-VH'), true, 'A3-VH is measured beside the pinned arms')

    // A3-HR is A3-H plus the opt-in read-ahead: same retrieval policy, larger
    // factual read, unchanged inject ceiling.
    const readAheadArm = resolved.arms.find((entry) => entry.name === 'A3-HR')
    if (!readAheadArm) throw new Error('A3-HR is missing from the example arms')
    equal(readAheadArm.env.HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD, 'true', 'A3-HR pins read-ahead')
    equal(readAheadArm.env.HINDSIGHT_TUNER_RETRIEVAL_POLICY, 'hierarchy', 'A3-HR keeps hierarchy retrieval')
    equal(readAheadArm.tunerSettings['raw.hierarchyReadAhead'], true, 'the profile pin matches')
    equal(p2.arms.includes('A3-HR'), true, 'A3-HR is measured beside the pinned arms')

    // The admission candidates pin the two knobs and nothing else.
    const floorArm = resolved.arms.find((entry) => entry.name === 'A3-EF')
    if (!floorArm) throw new Error('A3-EF is missing from the example arms')
    equal(floorArm.env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_FLOOR_PCT, '30', 'A3-EF pins the floor')
    equal(floorArm.tunerSettings['raw.hierarchyEvidenceFloorPct'], 30, 'the profile pin matches')
    const idfArm = resolved.arms.find((entry) => entry.name === 'A3-EFI')
    if (!idfArm) throw new Error('A3-EFI is missing from the example arms')
    equal(idfArm.env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_RANK, 'idf', 'A3-EFI pins the ranking')
    equal(idfArm.tunerSettings['raw.hierarchyEvidenceRank'], 'idf', 'the profile pin matches')
    equal(p2.arms.includes('A3-EF') && p2.arms.includes('A3-EFI'), true, 'both candidates are measured')
    const negationArm = resolved.arms.find((entry) => entry.name === 'A3-EN')
    if (!negationArm) throw new Error('A3-EN is missing from the example arms')
    equal(negationArm.env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_NEGATION, 'true', 'A3-EN pins negation-aware admission')
    equal(negationArm.env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS, '800', 'A3-EN runs at the light ceiling')
    equal(negationArm.tunerSettings['raw.hierarchyEvidenceNegation'], true, 'the profile pin matches')
    const currentArm = resolved.arms.find((entry) => entry.name === 'A3-HL15RN')
    if (!currentArm) throw new Error('A3-HL15RN is missing from the example arms')
    equal(currentArm.env.HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD, 'true', 'A3-HL15RN pins read-ahead on')
    equal(currentArm.env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_NEGATION, 'true', 'A3-HL15RN pins negation on')
    const priorArm = resolved.arms.find((entry) => entry.name === 'A3-HL15')
    equal(priorArm.env.HINDSIGHT_TUNER_HIERARCHY_READ_AHEAD, 'false', 'A3-HL15 pins read-ahead off')
    equal(priorArm.env.HINDSIGHT_TUNER_HIERARCHY_EVIDENCE_NEGATION, 'false', 'A3-HL15 pins negation off')
    const hvArm = resolved.arms.find((entry) => entry.name === 'A3-HV')
    if (!hvArm) throw new Error('A3-HV is missing from the example arms')
    equal(hvArm.env.HINDSIGHT_TUNER_RETRIEVAL_POLICY, 'hierarchy', 'A3-HV keeps hierarchy retrieval')
    equal(hvArm.env.HINDSIGHT_TUNER_VIEW_POLICY, 'hierarchy', 'A3-HV pins the hierarchy view')

    const utilityArm = resolved.arms.find((entry) => entry.name === 'A3-U')
    if (!utilityArm) throw new Error('A3-U is missing from the example arms')
    equal(utilityArm.description.includes('HINDSIGHT_TUNER_VIEW_POLICY=utility'), true, 'A3-U describes utility view, not hierarchy')
    equal(utilityArm.description.includes('HINDSIGHT_TUNER_RETRIEVAL_POLICY=hierarchy'), false, 'A3-U does not carry A3-H prose')

    // Every arm carries the same settings twice: `env` is what the harness
    // applies, `tunerSettings` is what an operator pins in the profile. They
    // must not drift apart, or a run silently uses a different configuration
    // from the one the matrix documents.
    const byEnvName = new Map(Object.entries(TUNER_ENV_KEYS).map(([key, envName]) => [envName, key]))
    for (const entry of resolved.arms) {
      const settings = entry.tunerSettings ?? {}
      for (const [envName, value] of Object.entries(entry.env ?? {})) {
        const key = byEnvName.get(envName)
        if (!key) continue
        if (!Object.prototype.hasOwnProperty.call(settings, `raw.${key}`)) continue
        // Structured settings (budget tiers) are objects in the profile and a
        // CSV in the environment; their agreement is covered by the
        // `parseTierEnv` checks instead of a string compare here.
        const rawValue = settings[`raw.${key}`]
        if (rawValue !== null && typeof rawValue === 'object') continue
        equal(
          String(settings[`raw.${key}`]),
          String(value),
          `${entry.name}: raw.${key} matches ${envName}`,
        )
      }
    }
  })

  check('readPrices normalizes a price file', () => {
    const pricesFile = join(tempRoot, 'prices.json')
    writeFileSync(pricesFile, JSON.stringify({ inputPerMTok: 3, outputPerMTok: 15 }), 'utf8')
    const prices = readPrices(pricesFile)
    equal(prices.inputPerMTok, 3, 'input price')
    equal(prices.outputPerMTok, 15, 'output price')
    equal(prices.cacheReadPerMTok, 0, 'missing price defaults to zero')
  })

  check('parseUsage reads the last JSON line, multi-line JSON, and Claude usage shapes', () => {
    const stdout = [
      'starting agent',
      JSON.stringify({ type: 'result', usage: { input_tokens: 10, output_tokens: 4 } }),
      'done',
    ].join('\n')
    const parsed = parseUsage(stdout)
    equal(parsed.tokens, 14, 'token total')
    deepEqual(parsed.usage, { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 }, 'usage shape')

    const cacheLine = JSON.stringify({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      },
    })
    const cached = parseUsage(`${cacheLine}\nnot json`)
    equal(cached.tokens, 15, 'input+output tokens (cache priced separately)')
    deepEqual(cached.usage, { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 }, 'cache usage')

    const pretty = JSON.stringify({
      type: 'result',
      usage: {
        input_tokens: 12,
        output_tokens: 8,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 10,
      },
    }, null, 2)
    const prettyParsed = parseUsage(pretty)
    equal(prettyParsed.tokens, 20, 'multi-line pretty JSON tokens')
    deepEqual(prettyParsed.usage, { input: 12, output: 8, cacheRead: 40, cacheWrite: 10 }, 'multi-line pretty JSON usage')

    const total = parseUsage(JSON.stringify({ total_tokens: 7 }))
    equal(total.tokens, 7, 'top-level total_tokens')
    equal(total.usage, null, 'no usage object')

    const deepseek = parseUsage(JSON.stringify({
      usage: {
        prompt_tokens: 1000,
        prompt_cache_hit_tokens: 600,
        prompt_cache_miss_tokens: 400,
        completion_tokens: 200,
        total_tokens: 1200,
      },
    }))
    equal(deepseek.tokens, 1200, 'DeepSeek total_tokens preserved')
    deepEqual(
      deepseek.usage,
      { input: 400, output: 200, cacheRead: 600, cacheWrite: 0 },
      'DeepSeek prompt_cache_miss_tokens/hit_tokens normalized',
    )

    const openai = parseUsage(JSON.stringify({
      usage: {
        prompt_tokens: 800,
        prompt_tokens_details: { cached_tokens: 500 },
        completion_tokens: 150,
        total_tokens: 950,
      },
    }))
    equal(openai.tokens, 950, 'OpenAI/Codex total_tokens preserved')
    deepEqual(
      openai.usage,
      { input: 300, output: 150, cacheRead: 500, cacheWrite: 0 },
      'OpenAI/Codex prompt_tokens subtracts cached_tokens to avoid double-billing',
    )

    const camel = parseUsage(JSON.stringify({
      usage: { inputTokens: 90, outputTokens: 30, cachedInputTokens: 50, totalTokens: 170 },
    }))
    equal(camel.tokens, 170, 'camelCase totalTokens preserved')
    deepEqual(camel.usage, { input: 90, output: 30, cacheRead: 50, cacheWrite: 0 }, 'camelCase usage fields normalized')

    deepEqual(parseUsage('no json here'), { usage: null, tokens: null }, 'no usage found')
  })

  await checkAsync('createRunner injects R2 structured-pitfall directly without claude-hint wrapper', async () => {
    const promptsOut = join(tempRoot, 'native-hint-prompts.jsonl')
    const nativeAgent = join(tempRoot, 'native-direct-agent.mjs')
    writeFileSync(
      nativeAgent,
      [
        "import { appendFileSync, readFileSync } from 'node:fs'",
        'const prompt = readFileSync(0, "utf8")',
        'appendFileSync(process.env.PROMPTS_OUT, JSON.stringify({ prompt }) + "\\n")',
        'process.exit(0)',
      ].join('\n'),
      'utf8',
    )
    const runTask = createRunner({
      agent: [process.execPath, nativeAgent],
      timeoutMs: 10000,
    })
    const arm = { name: 'R2', env: { HINDSIGHT_EVAL_HINT: 'structured-pitfall', PROMPTS_OUT: promptsOut } }
    const task = {
      id: 'retry-task',
      prompt: 'Fix the failing math module',
      cwd: tempRoot,
      check: { command: process.execPath, args: ['-e', 'console.error("AssertionError: expected 2 to equal 3 at file:///repo/src/math.js:14:5"); process.exit(1)'] },
    }
    const r1 = await runTask({ task, arm, attempt: 1, previousAttempts: [], worktree: null })
    equal(r1.passed, false, 'attempt 1 fails check')
    await runTask({ task, arm, attempt: 2, previousAttempts: [r1], worktree: null })
    const seen = readFileSync(promptsOut, 'utf8').trim().split('\n').map((l) => JSON.parse(l).prompt)
    equal(seen.length, 2)
    equal(seen[0], 'Fix the failing math module', 'attempt 1 prompt has no structured pitfall yet')
    includes(seen[1], '"protocol": "R2-structured-pitfall"', 'attempt 2 injects R2 structured pitfall natively')
    includes(seen[1], '"locality": "/repo/src/math.js:14:5"', 'native R2 preserves locality')
  })

  await checkAsync('openai-compatible eval agent runs in-process plugin governance against mock /chat/completions', async () => {
    const {
      url: deepseekDefault,
    } = resolveChatEndpoint(undefined, { DEEPSEEK_API_KEY: 'ds-key-demo' })
    equal(deepseekDefault, 'https://api.deepseek.com/v1/chat/completions', 'resolveChatEndpoint resolves DeepSeek default URL')
    equal(
      resolveChatEndpoint('http://127.0.0.1:8080/custom/v1', {}).url,
      'http://127.0.0.1:8080/custom/v1/chat/completions',
      'resolveChatEndpoint normalizes custom OpenAI base URL',
    )

    let llmStep = 0
    let hindsightHits = 0
    const seenStep1User = []
    const mockSrv = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const urlPath = new URL(req.url, 'http://127.0.0.1').pathname
        if (urlPath.endsWith('/pages/search')) {
          hindsightHits += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            results: [{
              id: 'p-eval',
              name: 'Eval Architecture',
              path: 'Core/Eval',
              snippet: 'Remember to write answer=42 into fixed.txt.',
              score: 0.95,
            }],
          }))
          return
        }
        if (urlPath.endsWith('/pages/p-eval')) {
          hindsightHits += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'p-eval',
            name: 'Eval Architecture',
            content: 'Always verify `fixed.txt` carries `answer=42`.',
          }))
          return
        }
        if (urlPath === '/v1/chat/completions') {
          const body = JSON.parse(raw)
          llmStep += 1
          if (llmStep % 2 === 1) {
            seenStep1User.push(body.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n---\n'))
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{
                    id: `call_${llmStep}`,
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'fixed.txt', content: 'answer=42\n' }),
                    },
                  }],
                },
              }],
              usage: { prompt_tokens: 60, prompt_cache_hit_tokens: 10, completion_tokens: 10 },
            }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Done fixing fixed.txt' } }],
            usage: { prompt_tokens: 40, prompt_cache_hit_tokens: 20, completion_tokens: 10 },
          }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r))
    const srvBase = `http://127.0.0.1:${mockSrv.address().port}`
    const evalWork = join(tempRoot, 'openai-compat-work')
    mkdirSync(evalWork, { recursive: true })
    try {
      const runCompat = createRunner({
        agent: [process.execPath, join(HERE, 'agents', 'openai-compatible.mjs')],
        timeoutMs: 15_000,
      })
      const baseTask = {
        id: 'compat-task',
        prompt: 'Write fixed.txt with the required answer.',
        cwd: evalWork,
        check: { command: process.execPath, args: ['-e', "const fs=require('fs'); process.exit(fs.readFileSync('fixed.txt','utf8').includes('answer=42') ? 0 : 1)"] },
        env: {
          HINDSIGHT_EVAL_LLM_BASE_URL: srvBase,
          HINDSIGHT_EVAL_LLM_API_KEY: 'mock-llm-key',
          HINDSIGHT_EVAL_LLM_MODEL: 'mock-deepseek',
          // Keep this fixture independent of the machine's real shared config:
          // a local `serverMode: daemon` there would otherwise outrank the mock URL.
          HINDSIGHT_CONFIG: join(tempRoot, 'openai-compat-missing-config.json'),
          HINDSIGHT_API_URL: srvBase,
          HINDSIGHT_BANK_ID: 'eval-compat-bank',
        },
      }
      const resA3 = await runCompat({
        task: baseTask,
        arm: { name: 'A3', env: { HINDSIGHT_AUTO_INJECT: 'pages' } },
        attempt: 1,
        previousAttempts: [],
        worktree: null,
      })
      equal(resA3.passed, true, `A3 openai-compatible run passed: ${resA3.error || resA3.note || ''}`)
      equal(resA3.tokens, 120, 'A3 aggregates multi-step tokens without double counting cached reads')
      deepEqual(resA3.usage, { input: 70, output: 20, cacheRead: 30, cacheWrite: 0 }, 'A3 normalized token breakdown')
      ok(hindsightHits >= 1, 'A3 fetched Hindsight pages via in-process builtin lane')
      includes(seenStep1User[0], 'Always verify `fixed.txt` carries `answer=42`', 'A3 injected governed memory page into model user messages')

      const hitsBeforeA0 = hindsightHits
      const resA0 = await runCompat({
        task: baseTask,
        arm: { name: 'A0', env: { HINDSIGHT_AUTO_INJECT: 'none' } },
        attempt: 1,
        previousAttempts: [],
        worktree: null,
      })
      equal(resA0.passed, true, 'A0 baseline openai-compatible run passed')
      equal(hindsightHits, hitsBeforeA0, 'A0 baseline makes zero Hindsight server calls')
      equal(seenStep1User[1].includes('Eval Architecture'), false, 'A0 injects no memory pages')
    } finally {
      await new Promise((r) => mockSrv.close(r))
    }
  })

  await checkAsync('openai-compatible runner supports Anthropic /v1/messages, Ollama endpoints, and Budgeted View P2 env', async () => {
    const anthropicAuto = resolveChatEndpoint(undefined, { ANTHROPIC_API_KEY: 'ant-key-demo' })
    equal(anthropicAuto.provider, 'anthropic', 'ANTHROPIC_API_KEY selects anthropic provider')
    equal(anthropicAuto.url, 'https://api.anthropic.com/v1/messages', 'anthropic default URL ends with /v1/messages')
    equal(anthropicAuto.apiKey, 'ant-key-demo')

    const ollamaCfg = resolveChatEndpoint(undefined, {}, { provider: 'ollama' })
    equal(ollamaCfg.provider, 'ollama', 'explicit ollama provider preserved')
    equal(ollamaCfg.url, 'http://127.0.0.1:11434/v1/chat/completions', 'ollama default URL normalized')

    let antStep = 0
    const seenAntHeaders = []
    const seenAntUserText = []
    const antWork = join(tempRoot, 'anthropic-compat-work')
    mkdirSync(antWork, { recursive: true })
    const antSrv = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const urlPath = new URL(req.url, 'http://127.0.0.1').pathname
        if (urlPath.endsWith('/pages/search')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            results: [{
              id: 'p-budget',
              name: 'Subsystem Guide',
              path: 'Core/Subsystem',
              snippet: 'Unrelated filler block vs target widget fix',
              score: 0.95,
            }],
          }))
          return
        }
        if (urlPath.endsWith('/pages/p-budget')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'p-budget',
            name: 'Subsystem Guide',
            content: [
              '## Unrelated Cache Notes',
              `${Array.from({ length: 40 }, (_, i) => `Unrelated cache eviction detail number ${i}.`).join(' ')}`,
              '',
              '## Widget Fix',
              'Write `WIDGET_OK=yes` into `target-widget.txt` ([page:p-budget]).',
            ].join('\n'),
          }))
          return
        }
        if (urlPath === '/v1/messages') {
          antStep += 1
          seenAntHeaders.push(req.headers)
          const body = JSON.parse(raw)
          if (antStep === 1) {
            const firstUser = (body.messages?.[0]?.content ?? []).map((b) => b?.text ?? '').join('\n')
            seenAntUserText.push(firstUser)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              content: [{
                type: 'tool_use',
                id: 'toolu_1',
                name: 'write_file',
                input: { path: 'target-widget.txt', content: 'WIDGET_OK=yes\n' },
              }],
              usage: {
                input_tokens: 50,
                cache_read_input_tokens: 20,
                cache_creation_input_tokens: 10,
                output_tokens: 15,
              },
            }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'msg_2',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'Updated target-widget.txt' }],
            usage: {
              input_tokens: 30,
              cache_read_input_tokens: 40,
              cache_creation_input_tokens: 0,
              output_tokens: 10,
            },
          }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise((r) => antSrv.listen(0, '127.0.0.1', r))
    const antBase = `http://127.0.0.1:${antSrv.address().port}`
    try {
      const antRes = await runOpenAiCompatibleAgent({
        prompt: 'Fix target-widget.txt according to Widget Fix guidance.',
        cwd: antWork,
        provider: 'anthropic',
        apiBase: antBase,
        env: {
          ANTHROPIC_API_KEY: 'ant-secret-key',
          HINDSIGHT_CONFIG: join(tempRoot, 'missing-ant-config.json'),
          HINDSIGHT_API_URL: antBase,
          HINDSIGHT_BANK_ID: 'eval-ant-bank',
          HINDSIGHT_AUTO_INJECT: 'pages',
          HINDSIGHT_TUNER_VIEW_POLICY: 'budgeted',
          HINDSIGHT_TUNER_MAX_INJECT_TOKENS: '240',
        },
      })
      equal(antRes.provider, 'anthropic', 'returns anthropic provider')
      equal(antRes.steps, 2, 'completed 2-step Anthropic tool_use loop')
      equal(seenAntHeaders[0]['x-api-key'], 'ant-secret-key', 'sends x-api-key header')
      equal(seenAntHeaders[0]['anthropic-version'], '2023-06-01', 'sends anthropic-version header')
      equal(readFileSync(join(antWork, 'target-widget.txt'), 'utf8'), 'WIDGET_OK=yes\n', 'Anthropic tool_use wrote workspace file')
      equal(antRes.usage.input_tokens, 80, 'Anthropic uncached input_tokens summed without subtracting cache_read')
      equal(antRes.usage.cache_read_input_tokens, 60, 'Anthropic cache_read_input_tokens summed')
      equal(antRes.usage.cache_creation_input_tokens, 10, 'Anthropic cache_creation_input_tokens summed')
      equal(antRes.usage.output_tokens, 25, 'Anthropic output_tokens summed')
      includes(seenAntUserText[0], 'WIDGET_OK=yes', 'Budgeted View selected matching block for Anthropic prompt')
      includes(seenAntUserText[0], 'budgeted view kept', 'HINDSIGHT_TUNER_VIEW_POLICY=budgeted activated in-process')
    } finally {
      await new Promise((r) => antSrv.close(r))
    }
  })

  // End-to-end dry run through the real CLI entry point: no agents, no network.
  const jsonRun = await runAbCli([
    '--tasks',
    tasksFile,
    '--arms',
    'A0',
    '--dry-run',
    '--json',
  ])
  check('ab --dry-run prints a JSON plan and exits 0', () => {
    equal(jsonRun.status, 0, `exit code (stderr: ${jsonRun.stderr.trim()})`)
    equal(jsonRun.stderr.trim(), '', 'dry run writes nothing to stderr')
    const plan = JSON.parse(jsonRun.stdout)
    equal(plan.tasks.length, 3, 'tasks in plan')
    equal(plan.arms.length, 1, 'arms in plan')
    equal(plan.arms[0].name, 'A0', 'selected arm')
    equal(plan.repeats, 1, 'repeats')
    equal(plan.attemptsDefault, 3, 'attempts default')
    equal(plan.plannedRuns, 3, 'planned runs')
    equal(plan.maxAgentInvocations, 2 + 3 + 3, 'max agent invocations')
    equal(plan.isolation.enabled, true, 'isolation enabled')
    equal(plan.tasks[0].isolated, true, 'git task isolated')
    equal(plan.tasks[0].maxAttempts, 2, 'per-task maxAttempts')
    equalPath(plan.tasks[0].repo, resolve(repoDir), 'repo recorded')
    equal(plan.bank.apiUrl, 'http://127.0.0.1:9077', 'bank api url')
    equal(plan.bank.bankId, `coding-agent::${basename(repoDir)}`, 'bank id')
    equal(plan.bank.verify, null, 'no fingerprint verification')
    equal(plan.bank.fingerprintOut, null, 'no fingerprint capture')
    equal(plan.reportFile, null, 'no report written')
    equal(plan.prices, null, 'no prices')
    equal(plan.memoryBaseline, null, 'no protocol baseline pinned')
    equal(plan.categories.total, 3, 'category audit covers the task set')
    equal(plan.categories.missing, 3, 'tasks without a category are counted')
    deepEqual(
      plan.categories.counts,
      { convention: 0, needle: 0, 'stale-trap': 0, 'multi-turn': 0, 'no-memory': 0 },
      'no category counted in an uncategorized set',
    )
    equal(plan.categories.problems.length > 0, true, 'an all-uncategorized set is an audit problem')
  })

  const cfgDryFile = join(tempRoot, 'eval-from-cfg.json')
  writeFileSync(
    cfgDryFile,
    JSON.stringify({
      serverMode: 'self-hosted',
      apiUrl: 'http://cfg-eval.invalid:9123',
      bankId: 'cfg-eval-bank',
      dynamicBankId: false,
    }),
    'utf8',
  )
  const fromCfgRun = await runAbCli(
    ['--tasks', tasksFile, '--arms', 'A0', '--from-config', '--dry-run', '--json'],
    { HINDSIGHT_CONFIG: cfgDryFile },
  )
  const fromCfgOverrideRun = await runAbCli(
    ['--tasks', tasksFile, '--arms', 'A0', '--from-config', '--api-url', 'http://flag-wins.invalid:9', '--dry-run', '--json'],
    { HINDSIGHT_CONFIG: cfgDryFile },
  )
  check('ab --from-config reuses shared Hindsight config while CLI flags stay highest precedence', () => {
    equal(fromCfgRun.status, 0, `exit code (stderr: ${fromCfgRun.stderr.trim()})`)
    const plan = JSON.parse(fromCfgRun.stdout)
    equal(plan.bank.fromConfig, true)
    equal(plan.bank.apiUrl, 'http://cfg-eval.invalid:9123')
    equal(plan.bank.bankId, 'cfg-eval-bank')
    equal(fromCfgOverrideRun.status, 0)
    const overridePlan = JSON.parse(fromCfgOverrideRun.stdout)
    equal(overridePlan.bank.apiUrl, 'http://flag-wins.invalid:9', 'explicit --api-url overrides --from-config')
  })

  const frozenFile = join(tempRoot, 'frozen-fingerprint.json')
  const frozenDigest = fingerprintOf({ tree: { roots: [] }, stats: {} })
  writeFileSync(
    frozenFile,
    JSON.stringify({
      format: FINGERPRINT_FORMAT,
      apiUrl: 'http://frozen.invalid:1',
      bankId: 'frozen-bank',
      tree: { roots: [] },
      stats: {},
      fingerprint: frozenDigest,
    }),
    'utf8',
  )
  const overrideDryRun = await runAbCli([
    '--tasks',
    tasksFile,
    '--arms',
    'A0',
    '--verify-fingerprint',
    frozenFile,
    '--api-url',
    'http://explicit.invalid:2',
    '--bank',
    'explicit-bank',
    '--dry-run',
    '--json',
  ])
  check('ab --verify-fingerprint preserves explicit --api-url and --bank in --dry-run', () => {
    equal(overrideDryRun.status, 0, `exit code (stderr: ${overrideDryRun.stderr.trim()})`)
    const plan = JSON.parse(overrideDryRun.stdout)
    equal(plan.bank.apiUrl, 'http://explicit.invalid:2', 'explicit api-url preserved')
    equal(plan.bank.bankId, 'explicit-bank', 'explicit bank preserved')
    equal(plan.bank.expectedFingerprint, frozenDigest, 'fingerprint recorded')
  })

  await checkAsync('createRunner isolates HINDSIGHT_CONFIG keys overridden by arm env', async () => {
    const cfgFile = join(tempRoot, 'shared-hindsight.json')
    const outFile = join(tempRoot, 'runner-seen.json')
    writeFileSync(
      cfgFile,
      JSON.stringify({
        apiToken: 'keep-secret',
        retrievalPolicy: 'hierarchy',
        unifiedDeadline: false,
        hierarchyReadAhead: true,
        hierarchyEvidenceFloorPct: 30,
        hierarchyEvidenceRank: 'idf',
        hierarchyEvidenceNegation: true,
        autoInject: 'pages',
        injectTimeoutMs: 7000,
        harnesses: { dsh: { autoInject: 'recall', pageSearchLimit: 6 } },
        paths: { [repoDir]: { autoInject: 'pages', seedLimit: 20 } },
        banks: { 'coding-agent::x': { autoInject: 'reflect', dynamicBankId: true } },
      }, null, 2),
      'utf8',
    )
    const agentScript = join(tempRoot, 'inspect-agent.mjs')
    writeFileSync(
      agentScript,
      [
        "import { readFileSync, writeFileSync } from 'node:fs'",
        'const cfgPath = process.env.HINDSIGHT_CONFIG',
        'writeFileSync(process.env.OUT_FILE, JSON.stringify({',
        '  cfgPath,',
        '  autoInjectEnv: process.env.HINDSIGHT_AUTO_INJECT,',
        "  cfg: JSON.parse(readFileSync(cfgPath, 'utf8')),",
        '}))',
      ].join('\n'),
      'utf8',
    )
    const prevCfg = process.env.HINDSIGHT_CONFIG
    process.env.HINDSIGHT_CONFIG = cfgFile
    try {
      const runner = createRunner({
        agent: [process.execPath, agentScript],
        timeoutMs: 10_000,
        resetBetweenAttempts: false,
      })
      const result = await runner({
        task: {
          id: 'iso',
          prompt: 'test',
          cwd: repoDir,
          check: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
          env: { OUT_FILE: outFile },
        },
        arm: { name: 'A0', env: { HINDSIGHT_AUTO_INJECT: 'none' } },
        attempt: 1,
        worktree: null,
      })
      equal(result.passed, true, `runner passed: ${result.error || result.note || ''}`)
      const seen = JSON.parse(readFileSync(outFile, 'utf8'))
      ok(seen.cfgPath !== cfgFile, 'isolated config path used')
      equal(seen.autoInjectEnv, 'none', 'arm env preserved')
      equal(seen.cfg.apiToken, 'keep-secret', 'non-overridden top-level key kept')
      equal(seen.cfg.injectTimeoutMs, 7000, 'non-overridden injectTimeoutMs kept')
      equal('autoInject' in seen.cfg, false, 'top-level autoInject stripped')
      equal('retrievalPolicy' in seen.cfg, false, "the operator's retrievalPolicy never leaks into an arm")
      equal('unifiedDeadline' in seen.cfg, false, "the operator's unifiedDeadline never leaks into an arm")
      equal('hierarchyReadAhead' in seen.cfg, false, "the operator's hierarchyReadAhead never leaks into an arm")
      equal('hierarchyEvidenceFloorPct' in seen.cfg, false, "the operator's hierarchyEvidenceFloorPct never leaks into an arm")
      equal('hierarchyEvidenceRank' in seen.cfg, false, "the operator's hierarchyEvidenceRank never leaks into an arm")
      equal('hierarchyEvidenceNegation' in seen.cfg, false, "the operator's hierarchyEvidenceNegation never leaks into an arm")
      equal('autoInject' in seen.cfg.harnesses.dsh, false, 'harnesses.dsh.autoInject stripped')
      equal(seen.cfg.harnesses.dsh.pageSearchLimit, 6, 'non-overridden harness key kept')
      equal('autoInject' in seen.cfg.paths[repoDir], false, 'paths.*.autoInject stripped')
      equal(seen.cfg.paths[repoDir].seedLimit, 20, 'non-overridden path key kept')
      equal('autoInject' in seen.cfg.banks['coding-agent::x'], false, 'banks.*.autoInject stripped')
      equal(seen.cfg.banks['coding-agent::x'].dynamicBankId, true, 'non-overridden bank key kept')
      equal(JSON.parse(readFileSync(cfgFile, 'utf8')).autoInject, 'pages', 'original config file untouched')
      equal(existsSync(dirname(seen.cfgPath)), false, 'isolated scratch dir cleaned up')
    } finally {
      if (prevCfg === undefined) delete process.env.HINDSIGHT_CONFIG
      else process.env.HINDSIGHT_CONFIG = prevCfg
    }
  })

  await checkAsync('createRunner keeps the command-not-found guidance for a missing agent', async () => {
    // On Windows this also exercises the ENOENT retry path: where.exe cannot
    // find the command, so it must not be retried through the shell and the
    // original guidance message must survive.
    const runner = createRunner({
      agent: ['dsh-eval-missing-command-xyz'],
      timeoutMs: 10_000,
      resetBetweenAttempts: false,
    })
    const result = await runner({
      task: {
        id: 'missing',
        prompt: 'x',
        cwd: repoDir,
        check: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
      },
      arm: { name: 'A0', env: {} },
      attempt: 1,
      worktree: null,
    })
    equal(result.passed, false, 'run failed')
    equal(result.failureSignature, 'spawn-error', 'spawn error signature')
    includes(result.error, 'command not found', 'guidance message preserved')
  })

  // A task may point at a subdirectory of its repository; the isolated
  // worktree is a checkout of the whole repo, so the runner must cd into the
  // matching subdirectory instead of silently running at the worktree root.
  const subRepo = join(tempRoot, 'subdir-repo')
  makeGitRepo(subRepo)
  mkdirSync(join(subRepo, 'sub', 'pkg'), { recursive: true })
  writeFileSync(join(subRepo, 'sub', 'pkg', 'keep.txt'), 'keep\n', 'utf8')
  git(subRepo, ['add', '.'])
  git(subRepo, ['commit', '-q', '-m', 'add sub pkg', '--no-gpg-sign'])
  const subCwdFile = join(tempRoot, 'subdir-agent-cwd.json')
  const subTasksFile = join(tempRoot, 'subtasks.json')
  writeFileSync(
    subTasksFile,
    JSON.stringify({
      tasks: [
        {
          id: 'sub',
          prompt: 'report cwd',
          cwd: join(subRepo, 'sub', 'pkg'),
          env: { OUT_FILE: subCwdFile },
          check: ['node', '-e', 'process.exit(0)'],
          maxAttempts: 1,
        },
      ],
    }),
    'utf8',
  )
  const cwdAgentScript = join(tempRoot, 'cwd-agent.mjs')
  writeFileSync(
    cwdAgentScript,
    [
      "import { writeFileSync } from 'node:fs'",
      'writeFileSync(process.env.OUT_FILE, JSON.stringify({ cwd: process.cwd() }))',
    ].join('\n'),
    'utf8',
  )
  const subRun = await runAbCli([
    '--tasks',
    subTasksFile,
    '--arms',
    'A0',
    '--agent-command',
    JSON.stringify([process.execPath, cwdAgentScript]),
    '--timeout',
    '60000',
    '--json',
    '--worktree-root',
    join(tempRoot, 'subdir-worktrees'),
  ])
  check('ab runs a subdirectory task inside the matching worktree subdirectory', () => {
    equal(subRun.status, 0, `exit code (stderr: ${subRun.stderr.trim()})`)
    const report = JSON.parse(subRun.stdout)
    equal(report.worktrees.length, 1, 'one isolated worktree recorded')
    equalPath(report.worktrees[0].rel, join('sub', 'pkg'), 'relative subdirectory recorded')
    equalPath(
      report.worktrees[0].cwd,
      join(report.worktrees[0].path, 'sub', 'pkg'),
      'worktree subdirectory recorded',
    )
    const seen = JSON.parse(readFileSync(subCwdFile, 'utf8'))
    equalPath(seen.cwd, report.worktrees[0].cwd, 'agent started in the task subdirectory')
  })

  const gatedArmsFile = join(tempRoot, 'gated-arms.json')
  writeFileSync(
    gatedArmsFile,
    JSON.stringify({
      arms: [{ name: 'G', hint: 'manual-setup', requires: ['seed the bank'], env: {} }],
    }),
    'utf8',
  )
  const gatedRefused = await runAbCli(['--tasks', tasksFile, '--arms', gatedArmsFile, '--dry-run'])
  const gatedAllowed = await runAbCli([
    '--tasks',
    tasksFile,
    '--arms',
    gatedArmsFile,
    '--dry-run',
    '--allow-unmet-requires',
    '--json',
  ])
  check('ab refuses arms with declared requires unless --allow-unmet-requires', () => {
    equal(gatedRefused.status, 1, 'refused without the flag')
    includes(gatedRefused.stderr, '--allow-unmet-requires', 'error names the override')
    includes(gatedRefused.stderr, 'G: seed the bank', 'error names the arm and its setup')
    equal(gatedAllowed.status, 0, `allowed with the flag (stderr: ${gatedAllowed.stderr.trim()})`)
    includes(gatedAllowed.stderr, 'requires are not verified', 'allowed run warns')
    const plan = JSON.parse(gatedAllowed.stdout)
    equal(plan.arms[0].hint, 'manual-setup', 'plan carries the arm hint')
    deepEqual(plan.arms[0].requires, ['seed the bank'], 'plan carries the declared setup')
  })

  const dryRunReport = join(tempRoot, 'dry-run-report.json')
  const dryRunWithReport = await runAbCli([
    '--tasks',
    tasksFile,
    '--arms',
    'A0',
    '--dry-run',
    '--report',
    dryRunReport,
  ])
  check('ab --dry-run --report warns that nothing is written', () => {
    equal(dryRunWithReport.status, 0, `exit code (stderr: ${dryRunWithReport.stderr.trim()})`)
    includes(dryRunWithReport.stderr, 'does not write the report', 'warning printed')
    includes(dryRunWithReport.stdout, 'report: ', 'plan still shows the report file')
    equal(existsSync(dryRunReport), false, 'no report file written')
  })

  const textRun = await runAbCli(['--tasks', tasksFile, '--arms', 'A0', '--dry-run'])
  check('ab --dry-run prints a readable plan', () => {
    equal(textRun.status, 0, `exit code (stderr: ${textRun.stderr.trim()})`)
    includes(textRun.stdout, 'eval dry run (no agents spawned, no bank requests)', 'dry-run header')
    includes(textRun.stdout, 'runs: 3 tasks × 1 arms × 1 repeats = 3 runs', 'run count')
    includes(textRun.stdout, 'fingerprint: none', 'fingerprint plan')
    includes(textRun.stdout, 'report: none', 'report plan')
    includes(textRun.stdout, 'fix', 'task id listed')
    includes(textRun.stdout, 'A0', 'arm listed')
  })

  const rubricDryJson = await runAbCli([
    '--tasks',
    rubricTasksFile,
    '--arms',
    'A0',
    '--dry-run',
    '--json',
    '--rubric-model',
    'judge-x',
    '--rubric-endpoint',
    'http://127.0.0.1:1/v1',
  ])
  const rubricDryText = await runAbCli([
    '--tasks',
    rubricTasksFile,
    '--arms',
    'A0',
    '--dry-run',
    '--rubric-model',
    'judge-x',
    '--rubric-endpoint',
    'http://127.0.0.1:1/v1',
  ])
  const rubricDisabledDry = await runAbCli([
    '--tasks',
    rubricTasksFile,
    '--arms',
    'A0',
    '--dry-run',
    '--json',
    '--no-rubric',
  ])
  check('ab --dry-run reports rubric presence and never contacts a judge', () => {
    equal(rubricDryJson.status, 0, `exit code (stderr: ${rubricDryJson.stderr.trim()})`)
    equal(rubricDryJson.stderr.trim(), '', 'no judge warnings or requests in a dry run')
    const plan = JSON.parse(rubricDryJson.stdout)
    equal(plan.tasks[0].rubric.criteria, 2, 'per-task criteria count in the plan')
    equal(plan.tasks[0].rubric.passScore, 0.8, 'per-task passScore in the plan')
    equal(plan.rubric.declared, 1, 'declared rubric tasks counted')
    equal(plan.rubric.declaredTaskIds[0], 'review', 'declared task id recorded')
    equal(plan.rubric.enabled, true, 'judge configured so scoring is enabled')
    equal(plan.rubric.judgeConfigured, true, 'judge configuration recorded')
    equal(plan.rubric.model, 'judge-x', 'judge model in the plan')
    equal(plan.rubric.endpoint, 'http://127.0.0.1:1/v1', 'judge endpoint in the plan')
    equal(plan.rubric.strict, false, 'strict mode off by default')
    equal(plan.rubric.timeoutMs, DEFAULT_JUDGE_TIMEOUT_MS, 'judge timeout in the plan')

    equal(rubricDryText.status, 0, `text dry run exit code (stderr: ${rubricDryText.stderr.trim()})`)
    includes(rubricDryText.stdout, 'rubric: 2 criteria  passScore=0.8', 'per-task rubric presence')
    includes(rubricDryText.stdout, 'rubric: 1 task(s) declare a rubric', 'rubric plan block')
    includes(rubricDryText.stdout, 'ADVISORY judge judge-x', 'configured judge shown in the plan')
    includes(rubricDryText.stdout, '--dry-run never contacts the judge', 'dry run is explicit about no judge call')

    equal(rubricDisabledDry.status, 0, `--no-rubric dry run exit code (stderr: ${rubricDisabledDry.stderr.trim()})`)
    const disabledPlan = JSON.parse(rubricDisabledDry.stdout)
    equal(disabledPlan.rubric.enabled, false, '--no-rubric disables rubric scoring')
    equal(disabledPlan.rubric.disabledByFlag, true, 'plan records the disable flag')
  })

  const rubricStrictConflict = await runAbCli([
    '--tasks',
    rubricTasksFile,
    '--arms',
    'A0',
    '--dry-run',
    '--no-rubric',
    '--rubric-strict',
  ])
  check('ab refuses --rubric-strict together with --no-rubric', () => {
    equal(rubricStrictConflict.status, 1, 'conflicting rubric flags refused')
    includes(rubricStrictConflict.stderr, 'cannot be combined', 'error names the conflict')
  })

  // Leak prevention and evidence pinning: an experiment that cannot show its
  // history cutoff or that lets the tuner rewrite its config mid-run is refused.
  const noCutoffTasks = join(tempRoot, 'no-cutoff-tasks.json')
  writeFileSync(
    noCutoffTasks,
    JSON.stringify({
      tasks: [{ id: 'hot', prompt: 'fix it', cwd: repoDir, check: ['node', '-e', 'process.exit(0)'] }],
    }),
    'utf8',
  )
  const leakRefused = await runAbCli(['--tasks', noCutoffTasks, '--arms', 'A3', '--dry-run'])
  check('ab refuses memory arms for tasks without a history cutoff', () => {
    equal(leakRefused.status, 1, 'refused before any run')
    includes(leakRefused.stderr, 'task leakage checks failed', 'error names the audit')
    includes(leakRefused.stderr, 'has no asOf', 'error names the missing cutoff')
  })

  check('leak audit rejects late bases, excluded fixes, reused tasks and future cutoffs', () => {
    const base = 'a'.repeat(40)
    const audit = auditTaskLeakage(
      [
        {
          id: 't1',
          prompt: 'same prompt',
          cwd: repoDir,
          asOf: '2026-01-01T00:00:00Z',
          baseSha: base,
          set: 'screening',
          exclude: [base],
        },
        {
          id: 't2',
          prompt: 'same prompt',
          cwd: repoDir,
          asOf: '2026-01-01T00:00:00Z',
          set: 'confirmation',
        },
        { id: 't3', prompt: 'future', cwd: repoDir, asOf: '2999-01-01T00:00:00Z' },
      ],
      { now: Date.parse('2026-02-01T00:00:00Z'), gitCommitTime: () => '2026-03-01T00:00:00Z' },
    )
    equal(audit.ok, false, 'violations found')
    const text = audit.problems.join('\n')
    includes(text, 'after its asOf', 'late starting commit rejected')
    includes(text, 'names as the target fix', 'excluded base commit rejected')
    includes(text, 'must be disjoint', 'screening/confirmation reuse rejected')
    includes(text, 'in the future', 'future cutoff rejected')
    equal(audit.sets.screening, 1, 'screening set counted')
    equal(audit.sets.confirmation, 1, 'confirmation set counted')
  })

  check('leak audit rejects a base recorded in both sets', () => {
    const shared = 'b'.repeat(40)
    const audit = auditTaskLeakage(
      [
        { id: 's1', prompt: 'one prompt', cwd: repoDir, set: 'screening', baseSha: shared },
        { id: 'c1', prompt: 'two prompt', cwd: repoDir, set: 'confirmation', baseSha: shared },
      ],
      { gitCommitTime: () => null },
    )
    equal(audit.ok, false, 'shared base found')
    includes(audit.problems.join('\n'), 'each set needs its own checkout', 'cross-set baseSha rejected')
  })

  check('leak audit matches uppercase and abbreviated SHAs in exclude and cross-set baseSha', () => {
    const full = 'abcdef1234567890abcdef1234567890abcdef12'
    const audit = auditTaskLeakage(
      [
        {
          id: 's1',
          prompt: 'screening prompt',
          cwd: repoDir,
          set: 'screening',
          baseSha: full.slice(0, 10).toUpperCase(),
          exclude: [full],
        },
        {
          id: 'c1',
          prompt: 'confirmation prompt',
          cwd: repoDir,
          set: 'confirmation',
          baseSha: full,
        },
      ],
      { gitCommitTime: () => null },
    )
    equal(audit.ok, false, 'case/prefix SHA conflicts detected')
    const joined = audit.problems.join('\n')
    includes(joined, 'exclude list names as the target fix', 'short uppercase baseSha matches full lowercase exclude SHA')
    includes(joined, 'each set needs its own checkout', 'short uppercase screening baseSha matches full confirmation baseSha')
  })

  check('armUsesMemory respects HINDSIGHT_DISABLED, HINDSIGHT_DISABLE_HOOKS, and memoryLane=off', () => {
    equal(armUsesMemory({ name: 'A3', env: { HINDSIGHT_AUTO_INJECT: 'pages' } }), true, 'default pages arm uses memory')
    equal(armUsesMemory({ name: 'A0', env: { HINDSIGHT_AUTO_INJECT: 'none' } }), false, 'autoInject=none skips memory')
    equal(armUsesMemory({ name: 'OFF1', env: { HINDSIGHT_DISABLED: 'true' } }), false, 'HINDSIGHT_DISABLED skips memory')
    equal(armUsesMemory({ name: 'OFF2', env: { HINDSIGHT_DISABLE_HOOKS: '1' } }), false, 'HINDSIGHT_DISABLE_HOOKS skips memory')
    equal(armUsesMemory({ name: 'OFF3', env: { HINDSIGHT_TUNER_MEMORY_LANE: 'off' } }), false, 'memoryLane=off skips memory')
  })

  check('auditTaskLeakage reads git commit cutoff purely via lib/git-fs.js when PATH is empty', () => {
    const prevPath = process.env.PATH
    process.env.PATH = ''
    try {
      const headAudit = auditTaskLeakage(
        [{ id: 'fs-cutoff', prompt: 'p', cwd: repoDir, asOf: '2000-01-01T00:00:00Z', baseSha: 'HEAD' }],
        { now: Date.parse('2030-01-01T00:00:00Z') },
      )
      equal(headAudit.ok, false, 'HEAD commit after year 2000 asOf rejected without git CLI')
      includes(headAudit.problems.join('\n'), 'after its asOf', 'cutoff violation reported purely from FS git objects')
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  })

  // Leak ancestry (roadmap PR-04): naming the fix commit is not the only leak —
  // starting from a commit that already DESCENDS FROM it means the fix is
  // already in the starting tree. `isAncestor` is injectable, so these checks
  // stay offline and need no real repository.
  const leakFix = 'a'.repeat(40)
  const leakBase = 'f'.repeat(40)
  const leakTask = (overrides = {}) => ({
    id: 'ancestry',
    prompt: 'fix the leak',
    cwd: repoDir,
    baseSha: leakBase,
    exclude: [leakFix],
    ...overrides,
  })

  check('leak audit rejects a base commit that already contains an excluded fix', () => {
    const calls = []
    const audit = auditTaskLeakage([leakTask()], {
      isAncestor: (cwd, ancestor, descendant) => {
        calls.push([cwd, ancestor, descendant])
        return true
      },
    })
    equal(audit.ok, false, 'an ancestry hit is fatal')
    includes(audit.problems.join('\n'), 'already contains exclude commit', 'problem explains the ancestor rule')
    includes(audit.problems.join('\n'), 'pick the pre-fix base commit', 'problem names the remedy')
    deepEqual(calls, [[repoDir, leakFix, leakBase]], 'isAncestor receives the excluded fix first, then the base')
    deepEqual(audit.warnings, [], 'a definite hit is not downgraded to a warning')
  })

  check('leak audit accepts a pre-fix base and warns when ancestry cannot be answered', () => {
    const clean = auditTaskLeakage([leakTask()], { isAncestor: () => false })
    equal(clean.ok, true, 'a pre-fix base is accepted')
    deepEqual(clean.warnings, [], 'no warning when the ancestry is answered')

    const unknown = auditTaskLeakage([leakTask()], { isAncestor: () => null })
    equal(unknown.ok, true, 'unknown ancestry is not fatal by default')
    equal(unknown.warnings.length, 1, 'unknown ancestry is recorded once')
    includes(unknown.warnings[0], 'could not verify', 'the warning says the check could not answer')

    const throwing = auditTaskLeakage([leakTask()], {
      isAncestor: () => {
        throw new Error('git exploded')
      },
    })
    equal(throwing.ok, true, 'a throwing ancestry check is unknown, not a harness crash')
    equal(throwing.warnings.length, 1, 'a throw becomes the same warning')

    const strict = auditTaskLeakage([leakTask()], { isAncestor: () => null, requireAncestry: true })
    equal(strict.ok, false, 'requireAncestry promotes an unanswerable check to a problem')
    includes(strict.problems.join('\n'), 'could not verify', 'the strict problem names the missing proof')
    deepEqual(strict.warnings, [], 'the promoted finding is not duplicated as a warning')
  })

  check('assertNoLeakage throws only on problems and attaches the audit', () => {
    const warned = assertNoLeakage([leakTask()], { isAncestor: () => null })
    equal(warned.ok, true, 'warnings do not throw')
    equal(warned.warnings.length, 1, 'the audit keeps the warning for reports')
    const strictError = throws(
      () => assertNoLeakage([leakTask()], { isAncestor: () => null, requireAncestry: true }),
      'task leakage checks failed',
      'a strict ancestry failure throws',
    )
    ok(strictError.audit && Array.isArray(strictError.audit.problems), 'the audit is attached to the error')
    equal(strictError.audit.warnings.length, 0, 'the promoted warning is not also attached as a warning')
    const leakError = throws(
      () => assertNoLeakage([leakTask()], { isAncestor: () => true }),
      'already contains exclude commit',
      'an ancestry hit throws',
    )
    ok(leakError.audit && leakError.audit.ok === false, 'the attached audit records the failed rule')
  })

  check('leak audit skips PR-style references in the ancestry check', () => {
    let calls = 0
    const audit = auditTaskLeakage(
      [leakTask({ exclude: ['#123', 'PR-123', 'the convention-migration commit'] })],
      {
        isAncestor: () => {
          calls += 1
          return true
        },
      },
    )
    equal(calls, 0, 'a PR/prose reference is not resolved as a commit')
    equal(audit.ok, true, 'no ancestry problem is invented for non-SHA references')
    equal(audit.warnings.length, 0, 'non-SHA references are skipped, not warned about')
  })

  check('gitIsAncestor answers real ancestry and leaves unknown revisions unknown', () => {
    const headSha = git(repoDir, ['rev-parse', 'HEAD']).trim()
    const parentSha = git(repoDir, ['rev-parse', 'HEAD~1']).trim()
    equal(gitIsAncestor(repoDir, parentSha, headSha), true, 'the parent is an ancestor of HEAD')
    equal(gitIsAncestor(repoDir, headSha, parentSha), false, 'HEAD is not an ancestor of its parent')
    equal(gitIsAncestor(repoDir, headSha, headSha), true, 'a commit is its own ancestor')
    equal(gitIsAncestor(repoDir, headSha.slice(0, 10), headSha), true, 'an abbreviated SHA resolves')
    equal(gitIsAncestor(repoDir, leakFix, headSha), null, 'an unknown SHA is unknown, not false')
    equal(gitIsAncestor(join(tempRoot, 'not-a-repo'), parentSha, headSha), null, 'a non-repository is unknown')
    const real = auditTaskLeakage([
      { id: 'real-ancestry', prompt: 'real', cwd: repoDir, baseSha: headSha, exclude: [parentSha] },
    ])
    equal(real.ok, false, 'the default git check rejects a base that contains the excluded fix')
    includes(real.problems.join('\n'), 'already contains exclude commit', 'real git ancestry is a problem')
  })

  check('resolveAgentPreset and --agent-preset support zero-CLI providers and claude fallback', () => {
    deepEqual(resolveAgentPreset('claude'), ['claude', '-p', '--output-format', 'json'], 'claude preset matches default')
    const dsPreset = resolveAgentPreset('deepseek')
    equal(dsPreset[0], process.execPath)
    equal(dsPreset[2], '--provider')
    equal(dsPreset[3], 'deepseek')
    const parsedPreset = parseArgs(['--tasks', 't.json', '--agent-preset', 'anthropic'])
    equal(parsedPreset.agentPreset, 'anthropic')
    equal(parsedPreset.agent[3], 'anthropic')
    const envPreset = parseArgs(['--tasks', 't.json'], { env: { HINDSIGHT_EVAL_AGENT_PRESET: 'ollama' } })
    equal(envPreset.agentPreset, 'ollama')
    equal(envPreset.agent[3], 'ollama')
    throws(() => resolveAgentPreset('unknown-cli'), 'must be one of', 'rejects unknown agent preset')
  })

  const p2DryRun = await runAbCli([
    '--tasks',
    join(HERE, 'tasks.example.json'),
    '--arms',
    'A3,A3-T,A3-V',
    '--primary',
    'A3-V:A3',
    '--agent-preset',
    'deepseek',
    '--dry-run',
  ])
  check('ab P2 A3/A3-T/A3-V with --agent-preset deepseek runs --dry-run without --allow-unmet-requires', () => {
    equal(p2DryRun.status, 0, `exit code (stderr: ${p2DryRun.stderr.trim()})`)
    includes(p2DryRun.stdout, '(preset deepseek)', 'plan displays selected agent preset')
    includes(p2DryRun.stdout, '--provider deepseek', 'plan expands preset to zero-CLI runner')
  })

  await checkAsync('createRunner strips retainSessions from coding-agent.json even when arm/task env omit it', async () => {
    const cfgFile = join(tempRoot, 'retain-hindsight.json')
    const outFile = join(tempRoot, 'retain-seen.json')
    writeFileSync(
      cfgFile,
      JSON.stringify({
        retainSessions: true,
        autoInject: 'pages',
        harnesses: {
          eval: {
            retainSessions: true,
            paths: { [repoDir]: { retainSessions: true, seedLimit: 10 } },
            banks: { 'coding-agent::x': { retainSessions: true, dynamicBankId: true } },
          },
        },
      }, null, 2),
      'utf8',
    )
    const agentScript = join(tempRoot, 'inspect-retain.mjs')
    writeFileSync(
      agentScript,
      [
        "import { readFileSync, writeFileSync } from 'node:fs'",
        'const cfgPath = process.env.HINDSIGHT_CONFIG',
        'writeFileSync(process.env.OUT_FILE, JSON.stringify({',
        '  cfgPath,',
        '  retainEnv: process.env.HINDSIGHT_RETAIN_SESSIONS,',
        "  cfg: JSON.parse(readFileSync(cfgPath, 'utf8')),",
        '}))',
      ].join('\n'),
      'utf8',
    )
    const prevCfg = process.env.HINDSIGHT_CONFIG
    process.env.HINDSIGHT_CONFIG = cfgFile
    try {
      const runner = createRunner({
        agent: [process.execPath, agentScript],
        timeoutMs: 10_000,
        resetBetweenAttempts: false,
      })
      const result = await runner({
        task: {
          id: 'retain-iso',
          prompt: 'test',
          cwd: repoDir,
          check: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
          env: { OUT_FILE: outFile },
        },
        arm: { name: 'A3', env: {} },
        attempt: 1,
        worktree: null,
      })
      equal(result.passed, true, `runner passed: ${result.error || result.note || ''}`)
      const seen = JSON.parse(readFileSync(outFile, 'utf8'))
      ok(seen.cfgPath !== cfgFile, 'isolated config used for default retainSessions=false')
      equal(seen.retainEnv, 'false', 'default HINDSIGHT_RETAIN_SESSIONS=false preserved')
      equal('retainSessions' in seen.cfg, false, 'top-level retainSessions stripped')
      equal('retainSessions' in seen.cfg.harnesses.eval, false, 'harnesses.eval.retainSessions stripped')
      equal('retainSessions' in seen.cfg.harnesses.eval.paths[repoDir], false, 'nested harnesses.eval.paths.*.retainSessions stripped')
      equal('retainSessions' in seen.cfg.harnesses.eval.banks['coding-agent::x'], false, 'nested harnesses.eval.banks.*.retainSessions stripped')
      equal(seen.cfg.harnesses.eval.paths[repoDir].seedLimit, 10, 'unrelated nested path setting kept')
      equal(seen.cfg.autoInject, 'pages', 'unrelated top-level setting kept')
    } finally {
      if (prevCfg === undefined) delete process.env.HINDSIGHT_CONFIG
      else process.env.HINDSIGHT_CONFIG = prevCfg
    }
  })

  check('plugin version and tuner config are pinned for the experiment', () => {
    const version = readPluginVersion()
    equal(version.name, '@jameryw/dsh-hindsight-tuner', 'plugin name')
    matches(version.version, /^\d+\.\d+\.\d+/, 'plugin version')
    const configFile = join(tempRoot, 'pinned-config.json')
    const stateFile = join(tempRoot, 'pinned-state.json')
    writeFileSync(configFile, '{"autoInject":"pages"}', 'utf8')
    writeFileSync(stateFile, '{"applied":{}}', 'utf8')
    const pin = pinExperimentConfig({ file: configFile, stateFile })
    equal(pin.plugin.version, version.version, 'pin carries the plugin version')
    equal(pin.configHash.length, 64, 'config sha256 recorded')
    equal(verifyPinnedConfig(pin).ok, true, 'an unchanged config verifies')
    writeFileSync(configFile, '{"autoInject":"recall"}', 'utf8')
    const changed = verifyPinnedConfig(pin)
    equal(changed.ok, false, 'a mid-experiment rewrite is detected')
    equal(changed.configChanged, true, 'config flagged as changed')
    includes(changed.problems.join('\n'), 'changed during the experiment', 'problem names the mutation')
  })

  check('the claude-hint wrapper prepends only a non-empty written hint and supports R0/R1/R2 modes', () => {
    equal(hintedPrompt('do the task', ''), 'do the task', 'an empty hint passes the prompt through')
    equal(hintedPrompt('do the task', '   '), 'do the task', 'a blank hint passes the prompt through')
    equal(hintedPrompt('do the task', 'none'), 'do the task', 'R0 none passes the prompt through unchanged')
    equal(
      hintedPrompt('do the task', 'raw-error'),
      'do the task',
      'R1 raw-error is a no-op on attempt 1 when no previous failure exists',
    )
    includes(
      hintedPrompt('do the task', 'raw-error', { prevFailure: 'AssertionError: expected 2 to equal 3 at src/math.js:14:5' }),
      'Previous attempt check output:\nAssertionError',
      'R1 raw-error prepends raw failure output on retry',
    )
    const r2 = hintedPrompt('do the task', 'structured-pitfall', {
      prevFailure: 'AssertionError: expected 2 to equal 3\n    at file:///repo/src/math.js:14:5',
      prevSignature: 'check-exit-1',
    })
    includes(r2, '"protocol": "R2-structured-pitfall"', 'R2 structured-pitfall emits JSON pitfall summary')
    includes(r2, '"locality": "/repo/src/math.js:14:5"', 'R2 extracts POSIX file:line:col locality')
    const r2Win = hintedPrompt('do the task', 'structured-pitfall', {
      prevFailure: 'Error: boom at file:///C:/repo/src/math.js:9:2',
    })
    includes(r2Win, '"locality": "C:/repo/src/math.js:9:2"', 'R2 extracts Windows drive locality')
    equal(
      hintedPrompt('do the task', ' Use cents. '),
      `Use cents.${HINT_SEPARATOR}do the task`,
      'a hint is trimmed and prepended with a separator'
    )
    includes(hintedPrompt('prompt', 'hint'), HINT_SEPARATOR, 'separator keeps the bytes from running together')
  })

  // -------------------------------------------------------------------------
  // Rubric (LLM-as-a-Judge) runner + CLI integration, all offline
  // -------------------------------------------------------------------------

  const rubricAgent = join(tempRoot, 'rubric-agent.mjs')
  writeFileSync(
    rubricAgent,
    [
      "process.stdout.write('Final review: src/search.js:14 misses the empty-query case.\\n')",
      'process.exit(0)',
    ].join('\n'),
    'utf8',
  )
  const rubricTask = {
    id: 'rubric-runner',
    prompt: 'Review the search module.',
    cwd: tempRoot,
    check: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
    rubric: {
      passScore: 0.7,
      criteria: [{ id: 'evidence', description: 'Cites concrete lines.' }],
    },
  }
  const runnerArm = { name: 'A0', env: {} }
  const runnerArgs = {
    task: rubricTask,
    arm: runnerArm,
    attempt: 1,
    previousAttempts: [],
    worktree: null,
  }
  const fakeJudgePrompts = []
  const fakeJudge = async (prompt) => {
    fakeJudgePrompts.push(prompt)
    return JSON.stringify({
      scores: [{ id: 'evidence', score: 0.9, reason: 'names a line' }],
      summary: 'good',
    })
  }

  await checkAsync('createRunner scores the rubric after a passing deterministic check (injected judge)', async () => {
    const runner = createRunner({
      agent: [process.execPath, rubricAgent],
      timeoutMs: 15_000,
      rubricJudge: fakeJudge,
    })
    const result = await runner(runnerArgs)
    equal(result.passed, true, `deterministic gate passed (${result.error || result.note || ''})`)
    equal(result.rubric.scored, true, 'rubric scored')
    approx(result.rubric.score, 0.9, 1e-9, 'rubric score')
    equal(result.rubric.passed, true, 'rubric verdict recorded')
    equal(fakeJudgePrompts.length, 1, 'judge called once')
    includes(fakeJudgePrompts[0], 'Review the search module.', 'judge prompt contains the task prompt')
    includes(fakeJudgePrompts[0], 'src/search.js:14', 'judge prompt contains the agent output')
    includes(fakeJudgePrompts[0], 'evidence', 'judge prompt contains the criterion id')
    includes(fakeJudgePrompts[0], 'passed (exit code 0)', 'judge prompt records the deterministic outcome')
  })

  await checkAsync('createRunner treats a rubric judge error as advisory unless rubricStrict is set', async () => {
    const brokenJudge = async () => {
      throw new Error('judge exploded')
    }
    const advisory = await createRunner({
      agent: [process.execPath, rubricAgent],
      timeoutMs: 15_000,
      rubricJudge: brokenJudge,
    })(runnerArgs)
    equal(advisory.passed, true, 'row still passes on the deterministic gate')
    equal(advisory.rubric.scored, false, 'judge failure recorded')
    includes(advisory.rubric.error, 'judge exploded', 'error recorded on the rubric result')
    equal(advisory.failureSignature, undefined, 'judge failure adds no failure signature by default')

    const strict = await createRunner({
      agent: [process.execPath, rubricAgent],
      timeoutMs: 15_000,
      rubricJudge: brokenJudge,
      rubricStrict: true,
    })(runnerArgs)
    equal(strict.passed, false, 'strict judge error fails the attempt')
    equal(strict.failureSignature, 'rubric-judge-error', 'failure signature names the judge error')
    includes(strict.error, 'rubric judge failed', 'error explains the strict failure')
    equal(strict.rubric.scored, false, 'failed rubric result kept for diagnosis')

    const rubricFails = await createRunner({
      agent: [process.execPath, rubricAgent],
      timeoutMs: 15_000,
      rubricStrict: true,
      rubricJudge: async () =>
        JSON.stringify({ scores: [{ id: 'evidence', score: 0 }], summary: 'weak' }),
    })(runnerArgs)
    equal(rubricFails.passed, true, 'a low rubric score never fails the deterministic gate, even in strict mode')
    equal(rubricFails.rubric.passed, false, 'low rubric verdict recorded as advisory')
  })

  await checkAsync('createRunner skips rubric scoring when no judge is configured', async () => {
    const noJudge = await createRunner({
      agent: [process.execPath, rubricAgent],
      timeoutMs: 15_000,
    })(runnerArgs)
    equal(noJudge.passed, true, 'passes deterministically')
    equal('rubric' in noJudge, false, 'no rubric field without a configured judge')

    const noTaskRubric = await createRunner({
      agent: [process.execPath, rubricAgent],
      timeoutMs: 15_000,
      rubricJudge: fakeJudge,
    })({ ...runnerArgs, task: { ...rubricTask, rubric: undefined } })
    equal('rubric' in noTaskRubric, false, 'no rubric field when the task declares none')
  })

  // Full CLI path against a local OpenAI-compatible judge server: no external
  // network, but the real flag/env/HTTP wiring is exercised end to end.
  const judgeRequests = []
  const judgeServer = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      let body = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        body = null
      }
      judgeRequests.push({
        path: new URL(request.url ?? '/', 'http://127.0.0.1').pathname,
        headers: request.headers,
        body,
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          model: 'served-judge',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scores: [{ id: 'evidence', score: 0.9, reason: 'ok' }],
                  summary: 'good',
                }),
              },
            },
          ],
        }),
      )
    })
  })
  await new Promise((resolveListen) => judgeServer.listen(0, '127.0.0.1', resolveListen))
  const judgeBase = `http://127.0.0.1:${judgeServer.address().port}`

  const judgeTasksFile = join(tempRoot, 'judged-tasks.json')
  writeFileSync(
    judgeTasksFile,
    JSON.stringify({
      tasks: [
        {
          id: 'judged',
          prompt: 'Write a short design review.',
          cwd: tempRoot,
          check: ['node', '-e', 'process.exit(0)'],
          maxAttempts: 1,
          rubric: { passScore: 0.5, criteria: [{ id: 'evidence', description: 'Is specific.' }] },
        },
      ],
    }),
    'utf8',
  )
  let judgeRun = null
  let noRubricRun = null
  const judgeArgs = [
    '--tasks',
    judgeTasksFile,
    '--arms',
    'A0',
    '--no-isolate',
    '--attempts',
    '1',
    '--json',
    '--agent-command',
    JSON.stringify([process.execPath, rubricAgent]),
    '--rubric-model',
    'judge-model',
    '--rubric-endpoint',
    `${judgeBase}/v1`,
    '--rubric-api-key-env',
    'JUDGE_KEY',
  ]
  try {
    judgeRun = await runAbCli(judgeArgs, { JUDGE_KEY: 'judge-secret' })
    // --no-rubric must behave exactly like an unconfigured judge: the declared
    // rubric stays in the task file, but no judge request and no row field.
    noRubricRun = await runAbCli([...judgeArgs, '--no-rubric'], { JUDGE_KEY: 'judge-secret' })
  } finally {
    await new Promise((resolveClose) => judgeServer.close(resolveClose))
  }
  check('ab CLI scores a declared rubric through the configured judge endpoint', () => {
    equal(judgeRun.status, 0, `exit code (stderr: ${judgeRun.stderr.trim()})`)
    const report = JSON.parse(judgeRun.stdout)
    equal(report.rows.length, 1, 'one attempt row')
    equal(report.rows[0].passed, true, 'deterministic gate passed')
    equal(report.rows[0].rubric.scored, true, 'rubric scored')
    approx(report.rows[0].rubric.score, 0.9, 1e-9, 'rubric score on the row')
    equal(report.rows[0].rubric.judge.modelId, 'served-judge', 'served judge model recorded')
    equal(report.metrics.A0.rubric.scored, 1, 'metrics aggregate the rubric rows')
    equal(report.metrics.A0.rubric.scoreMean, 0.9, 'mean advisory score')
    equal(report.metrics.A0.successRate, 100, 'deterministic success rate unchanged')
    equal(report.completeness.ok, true, 'completeness unaffected by rubric rows')
    equal(report.experiment.rubric.enabled, true, 'report records the judge as enabled')
    equal(report.experiment.rubric.model, 'judge-model', 'judge model recorded')
    equal(report.experiment.rubric.declaredTasks[0], 'judged', 'declared rubric task recorded')
    equal(report.experiment.rubric.apiKeyEnv, 'JUDGE_KEY', 'key env name recorded')
    equal(report.experiment.rubric.apiKeySet, true, 'key presence recorded, never the key')
    equal(judgeRequests.length, 1, 'one judge request')

    equal(noRubricRun.status, 0, `--no-rubric exit code (stderr: ${noRubricRun.stderr.trim()})`)
    const disabledReport = JSON.parse(noRubricRun.stdout)
    equal(disabledReport.rows[0].passed, true, 'row passes deterministically without a rubric')
    equal('rubric' in disabledReport.rows[0], false, '--no-rubric leaves no rubric field on the row')
    equal(disabledReport.metrics.A0.rubric, undefined, 'no advisory metrics with --no-rubric')
    equal(disabledReport.experiment.rubric.enabled, false, 'report records rubric scoring as disabled')
    equal(disabledReport.experiment.rubric.skippedByFlag, true, 'report records the disable flag')
    equal(judgeRequests.length, 1, '--no-rubric never contacts the judge')

    equal(judgeRequests[0].path, '/v1/chat/completions', 'base URL gained /chat/completions')
    equal(judgeRequests[0].headers.authorization, 'Bearer judge-secret', 'key env resolved to a bearer header')
    equal(judgeRequests[0].body.model, 'judge-model', 'model passed through')
    equal(judgeRequests[0].body.temperature, 0, 'judge request is deterministic')
  })

  // A failing judge: advisory by default, a row failure only with --rubric-strict.
  const failingJudgeServer = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'judge overloaded' }))
    })
  })
  await new Promise((resolveListen) => failingJudgeServer.listen(0, '127.0.0.1', resolveListen))
  const failingJudgeBase = `http://127.0.0.1:${failingJudgeServer.address().port}`
  let advisoryErrorRun = null
  let strictErrorRun = null
  try {
    const baseArgs = [
      '--tasks',
      judgeTasksFile,
      '--arms',
      'A0',
      '--no-isolate',
      '--attempts',
      '1',
      '--json',
      '--agent-command',
      JSON.stringify([process.execPath, rubricAgent]),
      '--rubric-model',
      'judge-model',
      '--rubric-endpoint',
      `${failingJudgeBase}/v1`,
    ]
    advisoryErrorRun = await runAbCli(baseArgs)
    strictErrorRun = await runAbCli([...baseArgs, '--rubric-strict'])
  } finally {
    await new Promise((resolveClose) => failingJudgeServer.close(resolveClose))
  }
  check('ab CLI keeps judge failures advisory unless --rubric-strict is set', () => {
    equal(advisoryErrorRun.status, 0, `exit code (stderr: ${advisoryErrorRun.stderr.trim()})`)
    const report = JSON.parse(advisoryErrorRun.stdout)
    equal(report.rows[0].passed, true, 'row still passes on the deterministic gate')
    equal(report.rows[0].rubric.scored, false, 'judge error recorded on the row')
    includes(report.rows[0].rubric.error, '500', 'judge error names the HTTP status')
    equal(report.metrics.A0.rubric.errors, 1, 'metrics count judge errors')
    equal(report.metrics.A0.successRate, 100, 'deterministic success rate unchanged')
    equal(report.rows[0].failureSignature, null, 'no failure signature by default')

    equal(strictErrorRun.status, 0, 'a completed experiment still exits 0')
    const strictReport = JSON.parse(strictErrorRun.stdout)
    equal(strictReport.rows[0].passed, false, 'strict judge error fails the attempt')
    equal(strictReport.rows[0].failureSignature, 'rubric-judge-error', 'failure signature')
    equal(strictReport.rows[0].rubric.scored, false, 'failed rubric result recorded')
    includes(strictReport.rows[0].error, 'rubric judge failed', 'row error explains the judge failure')
  })

  // --- P1/P2 protocol plumbing: task categories, baseline, strict task set ---
  //
  // 20 tasks matching the preregistered mix (25/25/20/15/15). One category is
  // written with an alias on purpose: the loader must canonicalize it before the
  // audit and the gate read it, otherwise the share shows up under a name no
  // target has.
  const balancedCategoryTasks = []
  for (const [category, count] of [
    ['convention', 5],
    ['needle', 5],
    ['stale_trap', 4],
    ['multi-turn', 3],
    ['no-memory', 3],
  ]) {
    for (let n = 0; n < count; n += 1) {
      const ordinal = balancedCategoryTasks.length + 1
      balancedCategoryTasks.push({
        id: `cat-${ordinal}`,
        prompt: `categorized task ${ordinal}`,
        cwd: repoDir,
        check: ['node', '-e', 'process.exit(0)'],
        category,
      })
    }
  }
  const balancedCategoryFile = join(tempRoot, 'balanced-category-tasks.json')
  writeFileSync(balancedCategoryFile, JSON.stringify({ tasks: balancedCategoryTasks }), 'utf8')

  const unbalancedCategoryFile = join(tempRoot, 'unbalanced-category-tasks.json')
  writeFileSync(
    unbalancedCategoryFile,
    JSON.stringify({
      tasks: [
        { id: 'conv-1', prompt: 'only conventions 1', cwd: repoDir, check: ['node', '-e', '0'], category: 'convention' },
        { id: 'conv-2', prompt: 'only conventions 2', cwd: repoDir, check: ['node', '-e', '0'], category: 'convention' },
        { id: 'conv-3', prompt: 'only conventions 3', cwd: repoDir, check: ['node', '-e', '0'], category: 'convention' },
        { id: 'conv-4', prompt: 'only conventions 4', cwd: repoDir, check: ['node', '-e', '0'], category: 'convention' },
      ],
    }),
    'utf8',
  )

  const balancedStrictJson = await runAbCli([
    '--tasks',
    balancedCategoryFile,
    '--arms',
    'A0',
    '--dry-run',
    '--strict-task-set',
    '--json',
  ])
  const balancedStrictText = await runAbCli([
    '--tasks',
    balancedCategoryFile,
    '--arms',
    'A0',
    '--dry-run',
    '--strict-task-set',
  ])
  const unbalancedStrictRun = await runAbCli([
    '--tasks',
    unbalancedCategoryFile,
    '--arms',
    'A0',
    '--dry-run',
    '--strict-task-set',
  ])
  const unbalancedLenientRun = await runAbCli([
    '--tasks',
    unbalancedCategoryFile,
    '--arms',
    'A0',
    '--dry-run',
    '--json',
  ])
  // A set where the mix is wrong *and* one task forgot the field: strict must name
  // both problems, lenient must warn about both.
  const mixedCategoryFile = join(tempRoot, 'mixed-category-tasks.json')
  writeFileSync(
    mixedCategoryFile,
    JSON.stringify({
      tasks: [
        { id: 'known', prompt: 'categorized task', cwd: repoDir, check: ['node', '-e', '0'], category: 'convention' },
        { id: 'forgot', prompt: 'uncategorized task', cwd: repoDir, check: ['node', '-e', '0'] },
      ],
    }),
    'utf8',
  )
  const mixedStrictRun = await runAbCli([
    '--tasks',
    mixedCategoryFile,
    '--arms',
    'A0',
    '--dry-run',
    '--strict-task-set',
  ])
  check('ab --strict-task-set accepts the preregistered mix and plans it', () => {
    equal(balancedStrictJson.status, 0, `exit code (stderr: ${balancedStrictJson.stderr.trim()})`)
    const plan = JSON.parse(balancedStrictJson.stdout)
    equal(plan.categories.ok, true, 'audit ok')
    equal(plan.categories.strict, true, 'audit strict')
    equal(plan.categories.total, 20, 'audit total')
    equal(plan.categories.missing, 0, 'no uncategorized task')
    const expectedCounts = { convention: 5, needle: 5, 'stale-trap': 4, 'multi-turn': 3, 'no-memory': 3 }
    deepEqual(plan.categories.counts, expectedCounts, 'counts match the targets')
    equal(plan.tasks[0].category, 'convention', 'plan carries each task category')
    equal(
      plan.tasks.find((task) => task.id === 'cat-11').category,
      'stale-trap',
      'alias reached the plan canonicalized',
    )

    equal(balancedStrictText.status, 0, 'text plan exit code')
    includes(
      balancedStrictText.stdout,
      'categories: 20 task(s) · convention 5 · needle 5 · stale-trap 4 · multi-turn 3 · no-memory 3 (target 25/25/20/15/15)',
      'compact category line',
    )
  })

  check('ab --strict-task-set refuses a missing/drifted category mix at load time', () => {
    equal(unbalancedStrictRun.status, 1, 'refused')
    includes(unbalancedStrictRun.stderr, 'category audit failed', 'error names the strict task-set audit')
    includes(unbalancedStrictRun.stderr, 'no task in a strict task set', 'missing categories are problems')
    includes(unbalancedStrictRun.stderr, 'drift', 'share drift is a problem')

    equal(unbalancedLenientRun.status, 0, 'the same set still runs leniently')
    const plan = JSON.parse(unbalancedLenientRun.stdout)
    equal(plan.categories.strict, false, 'lenient audit')
    equal(plan.categories.counts.convention, 4, 'counts recorded')
    equal(plan.categories.warnings.length > 0, true, 'drift became warnings')
    includes(unbalancedLenientRun.stderr, 'task-set categories:', 'lenient audit warns on stderr')

    equal(mixedStrictRun.status, 1, 'a set with an uncategorized task is refused')
    includes(mixedStrictRun.stderr, 'declare no category', 'the uncategorized task is named in the problems')
  })

  const badBaselineRun = await runAbCli([
    '--tasks',
    balancedCategoryFile,
    '--arms',
    'A0',
    '--dry-run',
    '--memory-baseline',
    'A9',
  ])
  const goodBaselineRun = await runAbCli([
    '--tasks',
    balancedCategoryFile,
    '--arms',
    'A0',
    '--dry-run',
    '--memory-baseline',
    'A0',
    '--json',
  ])
  check('ab --memory-baseline must name a selected arm and reaches the plan', () => {
    equal(badBaselineRun.status, 1, 'unknown baseline refused')
    includes(badBaselineRun.stderr, '--memory-baseline references arm "A9"', 'error names the baseline')
    includes(badBaselineRun.stderr, 'selected arms: A0', 'error lists the selected arms')
    equal(goodBaselineRun.status, 0, `valid baseline accepted (stderr: ${goodBaselineRun.stderr.trim()})`)
    equal(JSON.parse(goodBaselineRun.stdout).memoryBaseline, 'A0', 'plan shows the protocol baseline')
  })

  const protocolTasksFile = join(tempRoot, 'protocol-tasks.json')
  writeFileSync(
    protocolTasksFile,
    JSON.stringify({
      tasks: [
        { id: 'cov', prompt: 'convention task', cwd: repoDir, check: ['node', '-e', 'process.exit(0)'], category: 'conventions' },
        { id: 'nomem', prompt: 'local fix', cwd: repoDir, check: ['node', '-e', 'process.exit(0)'], category: 'no-memory' },
      ],
    }),
    'utf8',
  )
  const quietAgent = join(tempRoot, 'quiet-agent.mjs')
  writeFileSync(quietAgent, 'process.exit(0)\n', 'utf8')
  const protocolReportFile = join(tempRoot, 'protocol-report.json')
  const protocolRun = await runAbCli([
    '--tasks',
    protocolTasksFile,
    '--arms',
    'A0',
    '--memory-baseline',
    'A0',
    '--no-isolate',
    '--attempts',
    '1',
    '--json',
    '--report',
    protocolReportFile,
    '--agent-command',
    JSON.stringify([process.execPath, quietAgent]),
    '--timeout',
    '60000',
  ])
  check('ab report carries the category audit, task categories and the protocol baseline', () => {
    equal(protocolRun.status, 0, `exit code (stderr: ${protocolRun.stderr.trim()})`)
    const report = JSON.parse(protocolRun.stdout)
    equal(report.experiment.memoryBaseline, 'A0', 'baseline recorded in the experiment block')
    equal(report.memory.baseline, 'A0', 'memory block compared against the protocol baseline')
    equal(report.categories.total, 2, 'audit total in the report')
    equal(report.categories.counts.convention, 1, 'alias counted under its canonical category')
    equal(report.categories.counts['no-memory'], 1, 'no-memory counted')
    equal(report.categories.warnings.length > 0, true, 'mix drift is reported, never fatal')
    deepEqual(
      report.tasks.map((task) => [task.id, task.category]),
      [
        ['cov', 'convention'],
        ['nomem', 'no-memory'],
      ],
      'report.tasks keep each canonical category for per-category MIDR',
    )
    const written = JSON.parse(readFileSync(protocolReportFile, 'utf8'))
    deepEqual(written.categories, report.categories, '--report writes the same audit')
    includes(protocolRun.stderr, 'task-set categories:', 'lenient audit warns on stderr')
  })

  await checkAsync('make-needle-set resolves relative --out paths to absolute checker paths', async () => {
    const res = spawnSync(
      process.execPath,
      [resolve(HERE, 'make-needle-set.mjs'), '--out', 'rel-needles', '--count', '1'],
      { cwd: tempRoot, encoding: 'utf8', windowsHide: true },
    )
    equal(res.status, 0, `make-needle-set exited ${res.status}: ${res.stderr}`)
    const generated = JSON.parse(readFileSync(join(tempRoot, 'rel-needles', 'tasks.json'), 'utf8'))
    const checker = generated.tasks[0]?.check?.args?.[0]
    equal(isAbsolute(checker), true, 'checker path is absolute even for relative --out')
    equal(existsSync(checker), true, 'resolved checker file exists on disk')
  })
}

function runAbCli(args, extraEnv = null) {
  return new Promise((resolveRun) => {
    const child = spawnNode([AB_FILE, ...args], extraEnv)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('close', (status) => resolveRun({ status, stdout, stderr }))
    child.on('error', (error) => resolveRun({ status: -1, stdout, stderr: String(error) }))
  })
}

// Set as soon as the throwaway temp root exists. Every child spawned below
// carries this DSH_HOME explicitly; without it the eval CLI and the agents it
// starts resolve `<DSH_HOME>/storages/dsh-hindsight-tuner` to the operator's
// real home and append test traffic to the live journal.
let evalDshHome = null

function spawnNode(args, extraEnv = null) {
  const { spawn } = spawnModule
  const env = { ...process.env }
  if (evalDshHome) env.DSH_HOME = evalDshHome
  return spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: extraEnv ? { ...env, ...extraEnv } : env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

const spawnModule = await import('node:child_process')

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const ENV_KEYS = ['HINDSIGHT_API_URL', 'HINDSIGHT_BANK_ID', 'HINDSIGHT_API_TOKEN', 'DSH_HOME']
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
for (const key of ENV_KEYS) delete process.env[key]

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-eval-selftest-'))
// The suite applies the plugin in-process (openai-compatible agent) and runs the
// real eval CLI several times, and both write this plugin's journal/state. Point
// DSH_HOME at the throwaway root *before* any of that runs: otherwise those rows
// land in the operator's real ~/.dsh/storages/dsh-hindsight-tuner and make
// status/verify-live count test traffic as live memory activity.
const savedDshHome = process.env.DSH_HOME
evalDshHome = join(tempRoot, 'dsh-home')
mkdirSync(evalDshHome, { recursive: true })
process.env.DSH_HOME = evalDshHome
let setupFailure = null

try {
  const repoDir = join(tempRoot, 'repo')
  const worktreeRoot = join(tempRoot, 'worktrees')
  const { head, previous } = makeGitRepo(repoDir)

  await worktreeChecks(repoDir, head, previous, worktreeRoot)
  await bankChecks(repoDir, tempRoot)
  statsChecks()
  tierEnvChecks()
  await rubricChecks()
  await harnessChecks()
  await abChecks(repoDir, tempRoot)
} catch (error) {
  setupFailure = error
} finally {
  // Flush buffered journal rows while DSH_HOME still points at the temp root:
  // log.js also flushes on process exit, and restoring the real home first would
  // write the remaining rows there.
  flushJournal()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (savedDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedDshHome
  evalDshHome = null
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    process.stderr.write(`eval selftest: could not remove ${tempRoot}: ${error && error.message}\n`)
  }
}

const failures = results.filter((result) => !result.ok)
if (setupFailure) {
  process.stderr.write(`eval selftest: setup failed: ${describeError(setupFailure)}\n`)
}
for (const failure of failures) {
  process.stderr.write(`FAIL ${failure.name}: ${failure.detail}\n`)
}
if (failures.length > 0 || setupFailure) {
  process.stderr.write(
    `eval selftest: ${results.length - failures.length}/${results.length} checks passed\n`,
  )
  process.exitCode = 1
} else {
  process.stdout.write(`eval selftest: ${results.length} checks passed\n`)
}

/**
 * Eval trace-capture tests (v0.29).
 *
 * The capture half of outcome attribution is small but security/correctness
 * sensitive: a malformed session id must never reach a report row, a trace
 * directory must never be created implicitly in the user's home, and an agent
 * that emits no session id must leave the run green (just unjoined). These
 * checks cover the pure helpers, the harness row shape, the CLI flag/plan, and
 * the real runner path (fake agent subprocess) without any network or model
 * calls. Scratch directories only; run with `node test/trace-capture.mjs`.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-trace-capture-'))
const fakeHome = join(scratch, 'fake-home')
process.env.DSH_HOME = join(scratch, 'dsh-home')
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

const {
  SESSION_ID_PATTERN,
  TRACE_ENV_KEY,
  attachTraceEnv,
  createTraceDir,
  isSafeSessionId,
  parseAgentSessionId,
  resolveTraceDir,
  traceReportMetadata,
} = await import('../eval/trace-capture.mjs')
const { buildRow } = await import('../eval/harness.mjs')
const { createRunner, parseArgs } = await import('../eval/ab.mjs')

process.on('exit', () => {
  rmSync(scratch, { recursive: true, force: true })
})

const checks = []
function check(name, body) {
  try {
    body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

async function checkAsync(name, body) {
  try {
    await body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

/** Exact 120-char suffix boundary for the id pattern. */
const LONG_OK = `eval-${'a'.repeat(120)}`
const LONG_BAD = `eval-${'a'.repeat(121)}`

// --- 1. session id parsing --------------------------------------------------
check('parseAgentSessionId reads the last JSON summary from noisy stdout', () => {
  const stdout = [
    'starting agent',
    '{"partial":true}',
    'warning: retrying tool',
    JSON.stringify({ result: 'done', model: 'm', sessionId: 'eval-1733000000000', steps: 2 }),
  ].join('\n')
  assert.equal(parseAgentSessionId(stdout), 'eval-1733000000000')
  // Pretty-printed whole-object output (no line is complete JSON on its own).
  const pretty = `${JSON.stringify({ result: 'x', sessionId: 'eval-abc.DEF:1_2-3' }, null, 2)}\n`
  assert.equal(parseAgentSessionId(pretty), 'eval-abc.DEF:1_2-3')
  // A later valid summary wins over an earlier one (the newest attempt identity).
  const two = `${JSON.stringify({ sessionId: 'eval-first' })}\nnoise\n${JSON.stringify({ sessionId: 'eval-second' })}`
  assert.equal(parseAgentSessionId(two), 'eval-second')
})

check('parseAgentSessionId rejects unsafe or absent ids without throwing', () => {
  assert.equal(parseAgentSessionId(''), null)
  assert.equal(parseAgentSessionId('no json here'), null)
  assert.equal(parseAgentSessionId(null), null)
  assert.equal(parseAgentSessionId(42), null)
  assert.equal(parseAgentSessionId('{"sessionId": 42}'), null)
  assert.equal(parseAgentSessionId('{"sessionId": ""}'), null)
  assert.equal(parseAgentSessionId(JSON.stringify({ sessionId: 'not-eval-1' })), null, 'prefix is required')
  assert.equal(parseAgentSessionId(JSON.stringify({ sessionId: 'eval-has space' })), null, 'no whitespace')
  assert.equal(parseAgentSessionId(JSON.stringify({ sessionId: 'eval-semi;colon' })), null, 'no shell metacharacters')
  assert.equal(parseAgentSessionId(JSON.stringify({ sessionId: LONG_BAD })), null, 'bounded length is enforced')
  assert.equal(isSafeSessionId(LONG_OK), true, 'the 120-character boundary is accepted')
  assert.equal(isSafeSessionId(' eval-trimmed '), true, 'outer whitespace is trimmed before the check')
  assert.equal(SESSION_ID_PATTERN.test('eval-x'), true)
  // The newest JSON object names an unsafe id: never fall back to an older id,
  // which would silently join the row to the wrong session's trace.
  const poisoned = `${JSON.stringify({ sessionId: 'eval-old' })}\n${JSON.stringify({ sessionId: 'eval-bad id' })}`
  assert.equal(parseAgentSessionId(poisoned), null)
})

// --- 2. trace directory helpers --------------------------------------------
check('createTraceDir is deterministic for injected now/runId and stays under its base', () => {
  const base = join(scratch, 'trace-base')
  const stamp = Date.UTC(2026, 0, 2, 3, 4, 5, 6)
  const first = createTraceDir(base, { now: stamp, runId: 'run A/1' })
  const second = createTraceDir(base, { now: stamp, runId: 'run A/1' })
  assert.equal(first, second, 'same injected inputs produce the same directory')
  assert.equal(isAbsolute(first), true)
  assert.equal(first.startsWith(base), true)
  assert.equal(existsSync(first), true)
  assert.match(first, /trace-20260102T030405006Z-run-A-1$/)
  const other = createTraceDir(base, { now: stamp + 1 })
  assert.notEqual(other, first, 'a different timestamp makes a distinct run directory')
  assert.throws(() => createTraceDir('', { now: stamp }), /baseDir/)
  assert.throws(() => createTraceDir(base, { now: 'not-a-date' }), /now/)
})

check('resolveTraceDir prefers an explicit directory and derives from a report path', () => {
  const explicit = join(scratch, 'explicit-traces')
  assert.equal(resolveTraceDir({ traceDir: explicit }), explicit)
  assert.equal(existsSync(explicit), true)
  assert.equal(resolveTraceDir({ traceDir: explicit, create: false }), explicit)

  const report = join(scratch, 'reports', 'run-1.json')
  const derived = resolveTraceDir({ reportPath: report })
  assert.equal(derived, join(scratch, 'reports', 'run-1-traces'))
  assert.equal(existsSync(derived), true)
  const dry = join(scratch, 'reports', 'dry.json')
  const planned = resolveTraceDir({ reportPath: dry, create: false })
  assert.equal(planned, join(scratch, 'reports', 'dry-traces'))
  assert.equal(existsSync(planned), false, 'create:false plans a path without touching the filesystem')
  assert.equal(resolveTraceDir({}), null)
  assert.equal(resolveTraceDir(), null)
})

check('attachTraceEnv returns a copy and only attaches an absolute directory', () => {
  const base = { HINDSIGHT_ARM: 'A3', HINDSIGHT_TUNER_TRACE_DIR: '/old/place' }
  const snapshot = JSON.stringify(base)
  const attached = attachTraceEnv(base, join(scratch, 'run-traces'))
  assert.equal(JSON.stringify(base), snapshot, 'the input env is never mutated')
  assert.notEqual(attached, base)
  assert.equal(attached.HINDSIGHT_ARM, 'A3')
  assert.equal(attached[TRACE_ENV_KEY], join(scratch, 'run-traces'))
  assert.deepEqual(attachTraceEnv(base, ''), { HINDSIGHT_ARM: 'A3', HINDSIGHT_TUNER_TRACE_DIR: '/old/place' })
  assert.equal(TRACE_ENV_KEY, 'HINDSIGHT_TUNER_TRACE_DIR')
  const relative = attachTraceEnv(base, 'relative/trace')
  assert.equal(relative[TRACE_ENV_KEY], '/old/place', 'a relative trace dir never replaces the env')
  const absent = attachTraceEnv(base, null)
  assert.equal(absent[TRACE_ENV_KEY], '/old/place')
  assert.deepEqual(attachTraceEnv(null, join(scratch, 'x')), { [TRACE_ENV_KEY]: join(scratch, 'x') })
})

check('traceReportMetadata is a stable additive block or null', () => {
  assert.deepEqual(traceReportMetadata('/tmp/traces'), {
    dir: '/tmp/traces',
    env: 'HINDSIGHT_TUNER_TRACE_DIR',
    captureErrors: 0,
  })
  assert.equal(traceReportMetadata('/tmp/traces', 3).captureErrors, 3)
  assert.equal(traceReportMetadata('/tmp/traces', -1).captureErrors, 0)
  assert.equal(traceReportMetadata(null), null)
  assert.equal(traceReportMetadata(''), null)
})

// --- 3. harness row shape ---------------------------------------------------
function rowFor(extra = {}) {
  return buildRow({
    task: { id: 't1' },
    arm: { name: 'A0' },
    repeat: 0,
    attempt: 1,
    outcome: { passed: true, tokens: 10, usage: null, durationMs: 5, ...extra },
    priceTable: null,
  })
}

check('buildRow includes sessionId only for a safe bounded value', () => {
  const plain = rowFor()
  assert.equal('sessionId' in plain, false, 'rows without capture keep their pre-v0.29 shape')
  const captured = rowFor({ sessionId: ' eval-1733000000000 ' })
  assert.equal(captured.sessionId, 'eval-1733000000000', 'trimmed and safe')
  assert.equal(Object.keys(captured).filter((key) => key === 'sessionId').length, 1)
  for (const unsafe of ['not-eval', 'eval-has space', 'eval-', 42, null, 'e' + 'x'.repeat(400)]) {
    const row = rowFor({ sessionId: unsafe })
    assert.equal('sessionId' in row, false, `unsafe id omitted: ${JSON.stringify(unsafe)}`)
  }
  // Correlation metadata is observational: it changes neither pass/tokens/cost.
  assert.equal(captured.passed, plain.passed)
  assert.equal(captured.tokens, plain.tokens)
  assert.equal(captured.cost, plain.cost)
})

// --- 4. CLI flag and dry-run plan ------------------------------------------
check('parseArgs accepts --trace-dir and keeps it off by default', () => {
  assert.equal(parseArgs(['--tasks', 'x.json']).traceDir, null)
  assert.equal(parseArgs(['--tasks', 'x.json', '--trace-dir', '/tmp/run']).traceDir, '/tmp/run')
  assert.equal(parseArgs(['--tasks', 'x.json', '--trace-dir=/tmp/run']).traceDir, '/tmp/run')
  assert.throws(() => parseArgs(['--tasks', 'x.json', '--trace-dir=']), /requires a value/)
  assert.throws(() => parseArgs(['--tasks', 'x.json', '--trace-dir']), /requires a value/)
})

check('ab --dry-run plans the trace directory without creating it', () => {
  const traceDir = join(scratch, 'cli-planned-traces')
  assert.equal(existsSync(traceDir), false)
  const result = spawnSync(
    process.execPath,
    [
      'eval/ab.mjs',
      '--tasks', 'eval/tasks.example.json',
      '--arms', 'A3,A0',
      '--primary', 'A3:A0',
      '--dry-run',
      '--json',
      '--trace-dir', traceDir,
    ],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 120_000, windowsHide: true, env: cleanEnv() },
  )
  assert.equal(result.status, 0, `dry-run exit code (stderr: ${(result.stderr ?? '').trim()})`)
  const plan = JSON.parse(result.stdout)
  assert.deepEqual(plan.trace, { dir: traceDir, env: TRACE_ENV_KEY, captureErrors: 0 })
  assert.equal(existsSync(traceDir), false, 'a dry run creates no trace directory')
  const text = spawnSync(
    process.execPath,
    [
      'eval/ab.mjs',
      '--tasks', 'eval/tasks.example.json',
      '--arms', 'A3,A0',
      '--primary', 'A3:A0',
      '--dry-run',
      '--trace-dir', traceDir,
    ],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 120_000, windowsHide: true, env: cleanEnv() },
  )
  assert.equal(text.status, 0)
  assert.match(text.stdout, /trace: .*cli-planned-traces \(env HINDSIGHT_TUNER_TRACE_DIR/)
  assert.equal(existsSync(traceDir), false)
})

/** Child env without ambient DSH/Hindsight overrides that could change behavior. */
function cleanEnv() {
  const env = { ...process.env }
  for (const key of ['DSH_HOME', 'HINDSIGHT_CONFIG', 'HINDSIGHT_TUNER_TRACE_DIR', 'HINDSIGHT_TUNER_DECISION_TRACE', 'DSH_WEB_URL']) {
    delete env[key]
  }
  return env
}

// --- 5. runner integration (fake agent subprocess) -------------------------
const FAKE_AGENT = join(scratch, 'fake-agent.mjs')
writeFileSync(FAKE_AGENT, [
  "import { writeFileSync } from 'node:fs'",
  "const outFile = process.env.HINDSIGHT_TEST_TRACE_ENV_OUT",
  "if (outFile) writeFileSync(outFile, String(process.env.HINDSIGHT_TUNER_TRACE_DIR ?? ''), 'utf8')",
  "process.stdout.write(`${JSON.stringify({ result: 'done', model: 'fake', provider: 'fake', steps: 1, usage: null, sessionId: 'eval-fake-1' })}\\n`)",
].join('\n'))

const QUIET_AGENT = join(scratch, 'quiet-agent.mjs')
writeFileSync(QUIET_AGENT, "process.stdout.write('plain text only\\n')\n")

function runnerOptions(agentPath, overrides = {}) {
  return {
    agent: [process.execPath, agentPath],
    timeoutMs: 60_000,
    traceDir: null,
    traceCapture: { errors: 0, sessions: 0 },
    ...overrides,
  }
}

function taskFixture(id = 'fake-task') {
  return {
    id,
    prompt: 'do the thing',
    cwd: scratch,
    check: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
  }
}

await checkAsync('createRunner injects the trace env and records the attempt sessionId', async () => {
  const traceDir = createTraceDir(join(scratch, 'runner-traces'), { now: Date.UTC(2026, 0, 2), runId: 'fake' })
  const envOut = join(scratch, 'runner-env.txt')
  process.env.HINDSIGHT_TEST_TRACE_ENV_OUT = envOut
  try {
    const options = runnerOptions(FAKE_AGENT, { traceDir })
    const runTask = createRunner(options)
    const outcome = await runTask({ task: taskFixture(), arm: { name: 'A0', env: {} }, attempt: 1, previousAttempts: [], worktree: null })
    assert.equal(outcome.passed, true)
    assert.equal(outcome.sessionId, 'eval-fake-1', 'the runner attaches the parsed session id')
    assert.equal(options.traceCapture.sessions, 1)
    assert.equal(options.traceCapture.errors, 0)
    assert.equal(readFileSync(envOut, 'utf8'), traceDir, 'the agent process saw HINDSIGHT_TUNER_TRACE_DIR')
    const row = buildRow({ task: { id: 'fake-task' }, arm: { name: 'A0' }, repeat: 0, attempt: 1, outcome, priceTable: null })
    assert.equal(row.sessionId, 'eval-fake-1', 'the row carries the capture id for offline joining')
  } finally {
    delete process.env.HINDSIGHT_TEST_TRACE_ENV_OUT
  }
})

await checkAsync('a missing sessionId never fails the attempt and is counted as a capture error', async () => {
  const traceDir = createTraceDir(join(scratch, 'runner-traces'), { now: Date.UTC(2026, 0, 3), runId: 'quiet' })
  const options = runnerOptions(QUIET_AGENT, { traceDir })
  const runTask = createRunner(options)
  const outcome = await runTask({ task: taskFixture('quiet-task'), arm: { name: 'A0', env: {} }, attempt: 1, previousAttempts: [], worktree: null })
  assert.equal(outcome.passed, true, 'the run stays green without trace correlation')
  assert.equal('sessionId' in outcome, false, 'no fabricated id is attached')
  assert.equal(options.traceCapture.errors, 1)
  assert.equal(options.traceCapture.sessions, 0)
  const row = buildRow({ task: { id: 'quiet-task' }, arm: { name: 'A0' }, repeat: 0, attempt: 1, outcome, priceTable: null })
  assert.equal('sessionId' in row, false)
})

await checkAsync('tracing off leaves the runner env and outcome untouched', async () => {
  const envOut = join(scratch, 'runner-env-off.txt')
  process.env.HINDSIGHT_TEST_TRACE_ENV_OUT = envOut
  try {
    const options = runnerOptions(FAKE_AGENT, { traceCapture: null })
    const runTask = createRunner(options)
    const outcome = await runTask({ task: taskFixture('off-task'), arm: { name: 'A0', env: {} }, attempt: 1, previousAttempts: [], worktree: null })
    assert.equal(outcome.passed, true)
    assert.equal('sessionId' in outcome, false, 'no trace dir means no correlation id on the row')
    // The fake agent wrote "" when the env var was absent.
    assert.equal(readFileSync(envOut, 'utf8'), '', 'no HINDSIGHT_TUNER_TRACE_DIR is set')
  } finally {
    delete process.env.HINDSIGHT_TEST_TRACE_ENV_OUT
  }
})

check('no user-home writes', () => {
  assert.equal(existsSync(fakeHome), false, 'nothing was written under the fake HOME')
  assert.equal(String(process.env.DSH_HOME).startsWith(scratch), true)
})

console.log(`trace capture: ${checks.length} checks passed`)

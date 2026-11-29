/**
 * Eval trace-capture helpers (v0.29).
 *
 * The plugin's decision trace is written by `lib/observability/trace.js` into
 * `HINDSIGHT_TUNER_TRACE_DIR` (or the tuner dir under DSH_HOME). An eval run
 * needs two extra pieces to join those traces back to its attempt rows:
 *
 *   1. the plugin session id used by the in-process agent
 *      (`eval/agents/openai-compatible.mjs` prints it as `sessionId` on its
 *      final JSON line), so a row can name the trace's `sessionId`; and
 *   2. a per-run trace directory, so the agent process does not write decision
 *      records into the throwaway DSH_HOME where they would be deleted with the
 *      scratch profile.
 *
 * These helpers are deliberately small and pure so the CLI wiring in
 * `eval/ab.mjs` stays testable without spawning an agent. They never write into
 * the user's home: a trace directory only exists when the caller names a base
 * directory (or a report path to sit beside), and `attachTraceEnv` only sets an
 * absolute directory that the caller resolved.
 *
 * Observational only: the captured data is `propensity=1` deterministic
 * decision records plus optional attempt session ids. It cannot support
 * counterfactual claims (see `eval/outcomes.mjs`), and the default Claude CLI
 * agent emits no sessionId at all — its attempts stay unjoined.
 */

import { mkdirSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/** Env var the trace writer reads; exported so the report names the exact key. */
export const TRACE_ENV_KEY = 'HINDSIGHT_TUNER_TRACE_DIR'

/**
 * Safe eval session id: the in-process agent makes `eval-<timestamp>`.
 *
 * This is a format check, not a uniqueness or existence proof. Bounded so a
 * hostile/chatty agent stdout cannot inject a huge or structured value into a
 * report row, and restricted so the value stays a single token (a session id
 * containing whitespace or control characters is never trusted).
 */
export const SESSION_ID_PATTERN = /^eval-[A-Za-z0-9._:-]{1,120}$/

/** How many trailing stdout lines the parser inspects (no unbounded scan). */
const MAX_STDOUT_LINES = 200
/** Longest sanitized run-id fragment appended to a generated trace dir name. */
const MAX_RUN_ID_CHARS = 48

/**
 * Whether a value is a safe bounded eval session id.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafeSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value.trim())
}

/** Trimmed session id when safe, otherwise null (never throws). */
function normalizeSessionId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return SESSION_ID_PATTERN.test(trimmed) ? trimmed : null
}

/** Read `sessionId` off a parsed JSON object, or undefined when it has none. */
function sessionIdOf(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  return Object.prototype.hasOwnProperty.call(parsed, 'sessionId') ? parsed.sessionId : undefined
}

/**
 * Parse the in-process agent's session id from its stdout.
 *
 * The agent prints one JSON object (its final summary) as the last stdout line.
 * The parser accepts either that single whole-object output or the last
 * matching JSON line in a noisier stream, bounded to the newest
 * `MAX_STDOUT_LINES` lines so a chatty agent cannot turn row building into a
 * full-output scan. A JSON object that names `sessionId` but gives an unsafe
 * value is treated as "no capture" (it never falls back to an older id, which
 * would silently attribute a trace to the wrong session). Never throws.
 *
 * @param {unknown} stdout raw agent stdout
 * @returns {string|null}
 */
export function parseAgentSessionId(stdout) {
  if (typeof stdout !== 'string' || stdout.length === 0) return null
  const text = stdout.trim()
  if (!text) return null

  // Whole-object output (one JSON value, possibly pretty-printed).
  try {
    const whole = JSON.parse(text)
    const raw = sessionIdOf(whole)
    if (raw !== undefined) return normalizeSessionId(raw)
  } catch {
    // Not a single JSON value: fall through to the line scan.
  }

  const lines = text.split('\n')
  const start = Math.max(0, lines.length - MAX_STDOUT_LINES)
  for (let index = lines.length - 1; index >= start; index -= 1) {
    const line = lines[index].trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      const raw = sessionIdOf(parsed)
      if (raw !== undefined) return normalizeSessionId(raw)
    } catch {
      // Not JSON on this line: keep looking (agent may log before the summary).
    }
  }
  return null
}

/** Compact, filename-safe UTC stamp: deterministic for an injected `now`. */
function compactStamp(now) {
  let ms
  if (now === undefined) ms = Date.now()
  else if (now instanceof Date) ms = now.getTime()
  else if (typeof now === 'number') ms = now
  else throw new TypeError('createTraceDir: now must be a valid Date or epoch ms')
  const date = new Date(ms)
  if (!Number.isFinite(date.getTime())) throw new TypeError('createTraceDir: now must be a valid Date or epoch ms')
  return date.toISOString().replace(/[-:.]/g, '')
}

/** Sanitize a caller run id into a bounded filename fragment (may be empty). */
function safeRunId(runId) {
  if (typeof runId !== 'string' && typeof runId !== 'number') return ''
  return String(runId)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, MAX_RUN_ID_CHARS)
}

/**
 * Create (and return) an absolute, bounded trace directory under `baseDir`.
 *
 * Name: `trace-<compact UTC stamp>[-<sanitized runId>]`. The stamp makes two
 * runs on the same base distinct without a random source, and an injected
 * `now`/`runId` makes the result deterministic for tests. Nothing is written
 * outside `baseDir`; there is deliberately no user-home default.
 *
 * @param {string} baseDir directory to create the run directory in
 * @param {{now?: number|Date, runId?: string|number}} [options]
 * @returns {string} absolute created directory
 */
export function createTraceDir(baseDir, { now = Date.now(), runId = null } = {}) {
  if (typeof baseDir !== 'string' || baseDir.trim() === '') {
    throw new TypeError('createTraceDir: baseDir must be a non-empty path')
  }
  const base = resolve(baseDir.trim())
  const suffix = safeRunId(runId)
  const dir = join(base, `trace-${compactStamp(now)}${suffix ? `-${suffix}` : ''}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Resolve (and optionally create) the trace directory for a run.
 *
 * Explicit `traceDir` wins and is resolved to an absolute path. Otherwise a
 * `reportPath` gives a sibling directory named `<report-stem>-traces`, so the
 * evidence lands next to the report instead of in a temp home. When neither is
 * given the result is null: tracing stays off.
 *
 * @param {{traceDir?: string|null, reportPath?: string|null, create?: boolean}} [options]
 * @param {boolean} [options.create] when false only resolve (dry run); default true
 * @returns {string|null} absolute trace directory, or null
 */
export function resolveTraceDir({ traceDir = null, reportPath = null, create = true } = {}) {
  let dir = null
  if (typeof traceDir === 'string' && traceDir.trim() !== '') {
    dir = resolve(traceDir.trim())
  } else if (typeof reportPath === 'string' && reportPath.trim() !== '') {
    const report = resolve(reportPath.trim())
    const stem = basename(report).replace(/\.[^.]+$/, '') || 'report'
    dir = join(dirname(report), `${stem}-traces`)
  }
  if (dir === null) return null
  if (create) mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Stable report/plan metadata for a capture-enabled run.
 *
 * Shape: `{dir, env, captureErrors}` or null when tracing is off. Kept in this
 * module (rather than inline in eval/ab.mjs) so the report shape consumed by
 * eval/outcomes.mjs has one definition and can be tested without a full run.
 * `captureErrors` counts attempts that produced no parsable session id even
 * though tracing was requested — a missing id never fails a run.
 *
 * @param {string|null|undefined} traceDir absolute trace directory
 * @param {number} [captureErrors]
 * @returns {{dir: string, env: string, captureErrors: number}|null}
 */
export function traceReportMetadata(traceDir, captureErrors = 0) {
  if (typeof traceDir !== 'string' || traceDir.trim() === '') return null
  return {
    dir: traceDir.trim(),
    env: TRACE_ENV_KEY,
    captureErrors: Number.isInteger(captureErrors) && captureErrors > 0 ? captureErrors : 0,
  }
}

/**
 * Return a copy of `env` with `HINDSIGHT_TUNER_TRACE_DIR` set.
 *
 * Only a non-empty absolute directory is attached: a relative path would
 * resolve differently inside the agent than in the eval process, which is how
 * traces silently end up in two different places. The input env is never
 * mutated, and an absent/invalid trace directory changes nothing.
 *
 * @param {Record<string, string|undefined>} env
 * @param {string|null|undefined} traceDir
 * @returns {Record<string, string|undefined>}
 */
export function attachTraceEnv(env, traceDir) {
  const next = env && typeof env === 'object' && !Array.isArray(env) ? { ...env } : {}
  if (typeof traceDir !== 'string' || traceDir.trim() === '') return next
  const dir = traceDir.trim()
  if (!isAbsolute(dir) || /[\u0000-\u001f\u007f]/.test(dir)) return next
  next[TRACE_ENV_KEY] = dir
  return next
}

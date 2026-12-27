#!/usr/bin/env node
/**
 * CLI for the reproducible A/B evaluation harness.
 *
 * Responsibilities: parse flags, validate tasks/arms, resolve the Hindsight
 * bank, freeze/verify the bank fingerprint, create per-run git worktrees,
 * spawn the agent with the prompt on stdin, run the executable check, and
 * write the JSON + text report.
 *
 * Exit codes: 0 for a completed experiment (regardless of task outcomes) and
 * for --dry-run/--help; 1 only for harness errors (bad config, git missing,
 * bank unreachable during fingerprint verification, report write failure...).
 */

import { spawn, spawnSync } from 'node:child_process'
import { prepareRowSink } from './trajectory-row-journal.mjs'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveRuntimeTarget } from '../lib/memory-lane.js'
import { configPath, tunerState } from '../lib/config-file.js'
import { ENV_KEYS } from '../lib/diagnostics.js'
import { hintedPrompt } from './agents/claude-hint.mjs'
import { assignmentLookup, validateAssignment } from './assignment.mjs'
import {
  DEFAULT_ARMS,
  evaluate,
  formatReport,
  parsePrimary,
  summarize as summarizeCompat,
  writeReport,
} from './harness.mjs'
import { armUsesMemory, auditTaskLeakage } from './leak.mjs'
import {
  CATEGORY_SHARE_TARGETS,
  TASK_CATEGORIES,
  auditCategoryBalance,
  normalizeCategory,
} from './categories.mjs'
import {
  DEFAULT_JUDGE_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_CHARS,
  createHttpJudge,
  normalizeRubric,
  scoreRubric,
} from './rubric.mjs'
import * as stats from './stats.mjs'
import {
  attachTraceEnv,
  parseAgentSessionId,
  resolveTraceDir,
  traceReportMetadata,
} from './trace-capture.mjs'
import {
  assertFrozen,
  captureFingerprint,
  isStrictFingerprint,
  probeCapabilities,
  readFingerprint,
  resolveBank,
  uniqueBankId,
  writeFingerprint,
} from './bank.mjs'
import {
  createWorktree,
  disposeWorktree,
  repoRootOf,
  resetWorktree,
  verifyWorktree,
} from './worktree.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_AGENT = Object.freeze(['claude', '-p', '--output-format', 'json'])
export const AGENT_PRESETS = Object.freeze(['claude', 'openai', 'deepseek', 'anthropic', 'ollama'])

/** Resolve a named agent preset to an argv array for `eval/ab.mjs`. */
export function resolveAgentPreset(preset) {
  const normalized = String(preset ?? '').trim().toLowerCase()
  if (!normalized || !AGENT_PRESETS.includes(normalized)) {
    throw new Error(`--agent-preset must be one of ${AGENT_PRESETS.join(', ')} (got ${JSON.stringify(preset)})`)
  }
  if (normalized === 'claude') return [...DEFAULT_AGENT]
  return [process.execPath, resolve(HERE, 'agents', 'openai-compatible.mjs'), '--provider', normalized]
}
const DEFAULT_REPEATS = 1
const DEFAULT_TIMEOUT_MS = 600_000
const DEFAULT_ATTEMPTS = 3
const DEFAULT_BOOTSTRAPS = 4000
const DEFAULT_SEED = 20260101
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024
const EXAMPLE_ARMS_FILE = resolve(HERE, 'arms.example.json')
export const DEFAULT_RUBRIC_API_KEY_ENV = 'HINDSIGHT_EVAL_RUBRIC_API_KEY'
const ENV_TO_CONFIG_KEY = Object.fromEntries(
  Object.entries(ENV_KEYS).map(([configKey, envName]) => [envName, configKey]),
)

function hashFile(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch (error) {
    return error && error.code === 'ENOENT' ? null : 'unreadable'
  }
}

/** The plugin version is part of the evidence fingerprint, not process state. */
export function readPluginVersion() {
  const pkg = JSON.parse(readFileSync(resolve(HERE, '..', 'package.json'), 'utf8'))
  return { name: pkg.name, version: pkg.version }
}

/**
 * The DSH home this run writes its tuner journal/state under.
 *
 * The openai-compatible preset applies the plugin in-process, so an eval run
 * would otherwise append `activated`/`inject_*` rows to the operator's real
 * `<DSH_HOME>/storages/dsh-hindsight-tuner/tuner.jsonl` — indistinguishable from
 * live activity in `status` and `scripts/verify-live.mjs`. When DSH_HOME is
 * already set the operator asked for that home explicitly and it is kept; when
 * it is unset a scratch home is created under a per-run directory in the OS
 * temp dir (`dsh-hindsight-eval-run-*`) and removed on exit. Agent subprocesses
 * inherit the same DSH_HOME through buildEnvForRun().
 *
 * @param {{env?: object, root?: string}} [options] injection points for tests
 * @returns {{path: string, root: string|null, isolated: boolean, cleanup: () => void}}
 */
export function prepareDshHome(options = {}) {
  const env = options.env ?? process.env
  const explicit = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (explicit) return { path: explicit, root: null, isolated: false, cleanup: () => {} }
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'dsh-hindsight-eval-run-'))
  const path = join(root, 'dsh-home')
  mkdirSync(path, { recursive: true })
  env.DSH_HOME = path
  return {
    path,
    root,
    isolated: true,
    cleanup() {
      // Only undo our own override: a nested caller may have swapped it again.
      if (env.DSH_HOME === path) delete env.DSH_HOME
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // A leftover scratch directory must not fail an experiment.
      }
    },
  }
}

/**
 * Pin the pieces of host state an experiment must not silently move during a
 * run: the tuner's shared config file (autoTune may rewrite it), its state
 * file, the plugin version and the resolved settings it starts from. A
 * fingerprint of the config makes "the agent's config changed under the
 * experiment" a harness error instead of an unexplained performance shift.
 *
 * @param {{file?: string, stateFile?: string}} [options] injection points for tests
 * @returns {{plugin: object, file: string, configHash: string|null,
 *   stateFile: string, stateHash: string|null, autoTune: *, applied: string[],
 *   pinnedAt: string}}
 */
export function pinExperimentConfig(options = {}) {
  const state = tunerState()
  const file = resolve(options.file ?? configPath())
  const stateFile = resolve(options.stateFile ?? state.path)
  return {
    plugin: readPluginVersion(),
    file,
    configHash: hashFile(file),
    stateFile,
    stateHash: hashFile(stateFile),
    autoTune: state.autoTune,
    applied: state.applied,
    pinnedAt: new Date().toISOString(),
  }
}

/**
 * @param {object} pin result of `pinExperimentConfig`
 * @returns {{ok: boolean, problems: string[], configChanged: boolean,
 *   stateChanged: boolean}}
 */
export function verifyPinnedConfig(pin) {
  const configHash = hashFile(pin.file)
  const stateHash = hashFile(pin.stateFile)
  const configChanged = configHash !== pin.configHash
  const stateChanged = stateHash !== pin.stateHash
  const problems = []
  if (configChanged) {
    problems.push(
      `tuner config ${pin.file} changed during the experiment (${pin.configHash ?? 'absent'} -> ${configHash ?? 'absent'}); autoTune must not mutate the experiment config`,
    )
  }
  return { ok: problems.length === 0, problems, configChanged, stateChanged }
}

export const USAGE = `Usage: node eval/ab.mjs --tasks <file> [options]

Required:
  --tasks <file>              JSON task list ({tasks:[...]} or [...])
                              A task may declare "category" (convention | needle | stale-trap |
                              multi-turn | no-memory) and use \${VAR}/\$VAR in "cwd"/"checkCwd"
                              (expanded from the environment at load time, left literal when
                              unset); eval/README.md documents both.

Leak prevention (checked before any run, including --dry-run):
  With a memory arm, every task must declare "asOf": the ISO instant when its
  history was frozen. A task whose "baseSha" was committed after its "asOf", or
  whose "exclude" list names that commit, is refused. Tasks in the "screening"
  and "confirmation" sets must not reuse the same checkout and prompt.

Experiment:
  --arms <csv|file>           Arms: comma-separated names from eval/arms.example.json,
                              a JSON arms file, or an inline JSON array (default arms: A0,A2,A3)
  --allow-unmet-requires      Run arms whose declared "requires" setup is not verified
                              (default: refuse so a gated arm cannot run silently unconfigured)
  --repeats N                 Repetitions per (arm, task) (default ${DEFAULT_REPEATS})
  --attempts N                Max attempts per run when a task fails (default ${DEFAULT_ATTEMPTS})
  --assignment <file>         Experimental: run only the arm assigned by a frozen
                              randomized manifest (eval/assignment.mjs); not a paired design
  --primary A:B               Preregistered comparison: A is treatment, B is baseline
  --memory-baseline <ARM>     Arm the report's memory/MIDR block compares against (must be
                              one of the selected arms; e.g. A1 for P1, A3 for P2)
  --strict-task-set           Refuse a task set that misses a category, has uncategorized
                              tasks, or drifts more than 10pp from the preregistered mix
                              (default: the audit only warns)
  --seed N                    Bootstrap seed (default ${DEFAULT_SEED})
  --bootstraps N              Bootstrap resamples (default ${DEFAULT_BOOTSTRAPS})
  --prices <file>             USD per-million-token prices JSON
  --midr-threshold <rate>     MIDR gate ceiling for memory arms (0..1, default 0.05)
  --timeout ms                Per agent/check process timeout (default ${DEFAULT_TIMEOUT_MS})
  --agent-preset <name>       Zero-CLI or Claude preset: ${AGENT_PRESETS.join(' | ')}
                              (env HINDSIGHT_EVAL_AGENT_PRESET; non-claude presets run in-process via
                              eval/agents/openai-compatible.mjs with no external CLI)
  --agent-command "<cmd>"     Agent command; JSON array for args with spaces
                              (default: env HINDSIGHT_EVAL_AGENT_COMMAND or ${DEFAULT_AGENT.join(' ')};
                              or use zero-CLI ["node","eval/agents/openai-compatible.mjs"])

Isolation:
  --no-isolate                Do not create git worktrees; run in task.cwd
  --worktree-root <dir>       Parent directory for worktrees (default: os.tmpdir())
  --keep-worktrees            Keep worktrees after the experiment
  --reset-between-attempts    git reset --hard <baseSha> && git clean -fdx before attempts 2..N
  --no-reset-between-attempts Disable the reset (default)

Bank reproducibility:
  --bank <id>                 Hindsight bank id (env HINDSIGHT_BANK_ID)
  --from-config               Reuse ~/.hindsight/coding-agent.json (or HINDSIGHT_CONFIG)
                              when --api-url / --bank / --api-token are omitted
  --fresh-bank                Generate a timestamped unique bank id instead of reusing the
                              resolved default id (#6444: a crash-retried setup must not
                              delete a newly created bank)
  --api-url <url>             Hindsight API base URL (env HINDSIGHT_API_URL)
  --api-token <token>         Bearer token (env HINDSIGHT_API_TOKEN)
  --probe-capabilities        Probe separated Embedding and Operation Validator support
  --fingerprint-out <file>    Capture the bank fingerprint before running and write it
  --verify-fingerprint <file> Verify a frozen fingerprint before running (abort on drift)
  --strict-fingerprint        Capture/verify a strict content snapshot
                              (bank-fingerprint-strict@1) that hashes every page body, so an
                              edit that keeps the page tree unchanged is still detected.
                              Applies to --fingerprint-out and to a strict --verify-fingerprint
                              file; a legacy tree+stats file is refused in this mode.
  --fingerprint-allow-partial Accept a strict capture that could not read every page body.
                              The report labels the snapshot partial instead of aborting;
                              partial evidence is never a complete frozen-bank proof.

Rubric scoring (optional LLM-as-a-Judge, ADVISORY — never changes the deterministic gate):
  A task may declare "rubric": {criteria:[{id,description,weight?,min?,max?}], passScore?}.
  After its deterministic check passes, the agent's final output is scored against the rubric and
  the result is attached to the attempt row, aggregated into metrics[arm].rubric and printed as an
  advisory block. A rubric "passed": false never fails a row. A judge/parse error is recorded on
  the row as rubric.error and only fails the row with --rubric-strict.
  --rubric-model <id>         Judge model id (env HINDSIGHT_EVAL_RUBRIC_MODEL)
  --rubric-endpoint <url>     OpenAI-compatible base URL or full /chat/completions URL
                              (env HINDSIGHT_EVAL_RUBRIC_ENDPOINT, else OPENAI_BASE_URL,
                              else DEEPSEEK_BASE_URL)
  --rubric-api-key-env <ENV>  Env var holding the bearer token (default
                              HINDSIGHT_EVAL_RUBRIC_API_KEY; the value is never written to the
                              report, only the variable name)
  --rubric-timeout <ms>       Per-judge-request timeout (default ${DEFAULT_JUDGE_TIMEOUT_MS})
  --no-rubric                 Do not score rubrics even when tasks declare them
  --rubric-strict             A judge/parse error fails the attempt (failureSignature
                              rubric-judge-error); a low scoring rubric still does not fail it
  The judge runs only when a model and an endpoint are configured; otherwise rubric scoring is
  skipped with a warning. --dry-run reports rubric presence and never contacts a judge.

Trace capture (observational outcome attribution):
  --trace-dir <dir>           Persist plugin decision traces (decisions.jsonl) for each attempt
                              under <dir> and put each attempt's eval sessionId on its report row.
                              Sets HINDSIGHT_TUNER_TRACE_DIR for every attempt; the report carries
                              trace:{dir,env,captureErrors} and reports are joined offline by
                              eval/outcomes.mjs. An agent that emits no sessionId (e.g. the default
                              claude CLI preset) never fails the run; its attempts stay unjoined.

Output:
  --report <file>             Write the JSON report
  --durable-row-context <file>  Opt-in V8 one-attempt A0 row commit before final report
  --json                      Print the JSON report instead of text
  --dry-run                   Print the plan and exit 0 without spawning agents
  -h, --help                  Show this help
`

const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--keep-worktrees',
  '--reset-between-attempts',
  '--no-reset-between-attempts',
  '--no-isolate',
  '--allow-unmet-requires',
  '--from-config',
  '--fresh-bank',
  '--probe-capabilities',
  '--no-rubric',
  '--rubric-strict',
  '--strict-task-set',
  '--strict-fingerprint',
  '--fingerprint-allow-partial',
  '--help',
  '-h',
])
const VALUE_FLAGS = new Set([
  '--tasks',
  '--report',
  '--durable-row-context',
  '--trace-dir',
  '--repeats',
  '--timeout',
  '--arms',
  '--agent-preset',
  '--agent-command',
  '--attempts',
  '--worktree-root',
  '--bank',
  '--api-url',
  '--api-token',
  '--fingerprint-out',
  '--verify-fingerprint',
  '--assignment',
  '--primary',
  '--memory-baseline',
  '--bootstraps',
  '--seed',
  '--prices',
  '--midr-threshold',
  '--rubric-model',
  '--rubric-endpoint',
  '--rubric-api-key-env',
  '--rubric-timeout',
])

/** Split a command string respecting quotes and escaped spaces without breaking Windows paths. */
export function splitCommand(raw) {
  const source = String(raw ?? '')
  const parts = []
  let current = ''
  let quote = null
  let hasToken = false
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && index + 1 < source.length && ['"', '\\', '$'].includes(source[index + 1])) {
        current += source[index + 1]
        index += 1
      } else {
        current += ch
      }
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      hasToken = true
    } else if (ch === '\\' && index + 1 < source.length && /[\s'"\\]/.test(source[index + 1])) {
      current += source[index + 1]
      hasToken = true
      index += 1
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        parts.push(current)
        current = ''
        hasToken = false
      }
    } else {
      current += ch
      hasToken = true
    }
  }
  if (quote) throw new Error(`unterminated ${quote} quote in command: ${source}`)
  if (hasToken) parts.push(current)
  return parts
}

function parseInteger(value, flag, { min = 0 } = {}) {
  const text = String(value).trim()
  if (!/^[+-]?\d+$/.test(text)) {
    throw new Error(`${flag} requires an integer (got ${JSON.stringify(value)})`)
  }
  const number = Number(text)
  if (!Number.isSafeInteger(number)) {
    throw new Error(`${flag} requires a safe integer (got ${JSON.stringify(value)})`)
  }
  if (number < min) {
    throw new Error(`${flag} must be >= ${min} (got ${number})`)
  }
  return number
}

function parseRate(value, flag) {
  const text = String(value).trim()
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    throw new Error(`${flag} requires a number between 0 and 1 (got ${JSON.stringify(value)})`)
  }
  const number = Number(text)
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new Error(`${flag} must be between 0 and 1 (got ${number})`)
  }
  return number
}

/** Validate a judge endpoint early so a typo fails before any worktree is created. */
function parseJudgeEndpoint(value, flag) {
  const text = String(value).trim()
  if (!text) throw new Error(`${flag} requires a URL`)
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error(`${flag} requires an absolute http(s) URL (got ${JSON.stringify(value)})`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${flag} requires an http(s) URL (got ${url.protocol})`)
  }
  return text
}

/** Validate an env var name for --rubric-api-key-env (the value is read at run time). */
function parseEnvName(value, flag) {
  const text = String(value).trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    throw new Error(`${flag} requires a valid environment variable name (got ${JSON.stringify(value)})`)
  }
  return text
}

/** Trimmed env string or null. */
function envString(env, key) {
  const value = env ? env[key] : undefined
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseAgentCommand(value) {
  const text = String(value).trim()
  if (!text) throw new Error('--agent-command requires a command')
  if (text.startsWith('[')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`--agent-command JSON must be an array of strings: ${error.message}`)
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('--agent-command JSON must be a non-empty array of strings')
    }
    if (parsed.some((entry) => typeof entry !== 'string' || !entry)) {
      throw new Error('--agent-command JSON must contain only non-empty strings')
    }
    return parsed
  }
  const parts = splitCommand(text)
  if (parts.length === 0 || !parts[0]) throw new Error('--agent-command requires a command')
  return parts
}

function defaultOptions(env = process.env) {
  const envAgent = typeof env?.HINDSIGHT_EVAL_AGENT_COMMAND === 'string' && env.HINDSIGHT_EVAL_AGENT_COMMAND.trim() !== ''
    ? env.HINDSIGHT_EVAL_AGENT_COMMAND.trim()
    : null
  const envPresetRaw = !envAgent && typeof env?.HINDSIGHT_EVAL_AGENT_PRESET === 'string' && env.HINDSIGHT_EVAL_AGENT_PRESET.trim() !== ''
    ? env.HINDSIGHT_EVAL_AGENT_PRESET.trim().toLowerCase()
    : null
  const agent = envAgent
    ? parseAgentCommand(envAgent)
    : (envPresetRaw ? resolveAgentPreset(envPresetRaw) : [...DEFAULT_AGENT])
  // A rubric judge is usable only with a model and an endpoint. The endpoint
  // falls back through the conventional OpenAI-compatible base URLs so a local
  // gateway/llama.cpp-style server can be reused, but the judge is never
  // contacted unless rubric scoring actually runs.
  const endpointEnvName = envString(env, 'HINDSIGHT_EVAL_RUBRIC_ENDPOINT')
    ? 'HINDSIGHT_EVAL_RUBRIC_ENDPOINT'
    : envString(env, 'OPENAI_BASE_URL')
      ? 'OPENAI_BASE_URL'
      : envString(env, 'DEEPSEEK_BASE_URL')
        ? 'DEEPSEEK_BASE_URL'
        : null
  const rubricEndpoint = endpointEnvName ? envString(env, endpointEnvName) : null
  const rubricModel = envString(env, 'HINDSIGHT_EVAL_RUBRIC_MODEL')
  return {
    help: false,
    tasks: null,
    report: null,
    durableRowContext: null,
    // Experimental P2R: optional frozen randomized-assignment manifest.
    assignment: null,
    // v0.29 trace capture: null = no decision-trace directory; the value is the
    // absolute resolved directory once main() has planned/created it.
    traceDir: null,
    repeats: DEFAULT_REPEATS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    dryRun: false,
    arms: null,
    agentPreset: envPresetRaw,
    agent,
    agentRaw: envAgent ?? (envPresetRaw ? `preset:${envPresetRaw}` : DEFAULT_AGENT.join(' ')),
    attempts: DEFAULT_ATTEMPTS,
    isolate: true,
    worktreeRoot: null,
    bank: null,
    apiUrl: null,
    apiToken: null,
    fingerprintOut: null,
    verifyFingerprint: null,
    strictFingerprint: false,
    fingerprintAllowPartial: false,
    fromConfig: false,
    freshBank: false,
    probeCapabilities: false,
    midrThreshold: 0.05,
    primary: null,
    // The protocol baseline: the arm the memory/MIDR block compares against.
    // Defaults to the historical R0/A0 fallback so existing runs are unchanged.
    memoryBaseline: null,
    strictTaskSet: false,
    bootstraps: DEFAULT_BOOTSTRAPS,
    seed: DEFAULT_SEED,
    prices: null,
    json: false,
    keepWorktrees: false,
    resetBetweenAttempts: false,
    allowUnmetRequires: false,
    rubricModel,
    rubricModelSource: rubricModel ? 'HINDSIGHT_EVAL_RUBRIC_MODEL' : null,
    rubricEndpoint,
    rubricEndpointSource: endpointEnvName ? `env:${endpointEnvName}` : null,
    rubricApiKeyEnv: DEFAULT_RUBRIC_API_KEY_ENV,
    rubricTimeoutMs: DEFAULT_JUDGE_TIMEOUT_MS,
    noRubric: false,
    rubricStrict: false,
    rubricJudge: null,
  }
}

/**
 * True when a token is a flag this parser knows. Used to tell a missing value
 * (`--report --dry-run`) from a legitimate value that happens to start with
 * `--` (`--report --odd.json`).
 */
function isKnownFlag(value) {
  const text = String(value)
  const equalsIndex = text.indexOf('=')
  const name = equalsIndex > 0 ? text.slice(0, equalsIndex) : text
  return BOOLEAN_FLAGS.has(name) || VALUE_FLAGS.has(name)
}

/** Parse CLI argv (without `node eval/ab.mjs`). Throws on invalid usage. */
export function parseArgs(argv = [], { env = process.env } = {}) {
  if (!Array.isArray(argv)) throw new TypeError('parseArgs requires an array of arguments')
  const options = defaultOptions(env)
  let index = 0
  while (index < argv.length) {
    const token = String(argv[index])
    if (BOOLEAN_FLAGS.has(token)) {
      switch (token) {
        case '--dry-run':
          options.dryRun = true
          break
        case '--json':
          options.json = true
          break
        case '--keep-worktrees':
          options.keepWorktrees = true
          break
        case '--reset-between-attempts':
          options.resetBetweenAttempts = true
          break
        case '--no-reset-between-attempts':
          options.resetBetweenAttempts = false
          break
        case '--no-isolate':
          options.isolate = false
          break
        case '--allow-unmet-requires':
          options.allowUnmetRequires = true
          break
        case '--from-config':
          options.fromConfig = true
          break
        case '--fresh-bank':
          options.freshBank = true
          break
        case '--probe-capabilities':
          options.probeCapabilities = true
          break
        case '--no-rubric':
          options.noRubric = true
          break
        case '--rubric-strict':
          options.rubricStrict = true
          break
        case '--strict-task-set':
          options.strictTaskSet = true
          break
        case '--strict-fingerprint':
          options.strictFingerprint = true
          break
        case '--fingerprint-allow-partial':
          options.fingerprintAllowPartial = true
          break
        default:
          options.help = true
          break
      }
      index += 1
      continue
    }
    const equalsIndex = token.startsWith('--') ? token.indexOf('=') : -1
    const flag = equalsIndex > 0 ? token.slice(0, equalsIndex) : token
    if (VALUE_FLAGS.has(flag)) {
      let value
      if (equalsIndex > 0) {
        value = token.slice(equalsIndex + 1)
        // `--flag=` is an ambiguous empty value; an empty string is never a
        // useful path/count, and silently accepting it hides a shell mistake.
        if (!value) throw new Error(`${flag} requires a value`)
        index += 1
      } else {
        value = argv[index + 1]
        // Only undefined or a known flag means the value is missing: a path can
        // legitimately start with `--` (e.g. `--report --odd.json`).
        if (value === undefined || isKnownFlag(value)) {
          throw new Error(`${flag} requires a value`)
        }
        index += 2
      }
      switch (flag) {
        case '--tasks':
          options.tasks = String(value)
          break
        case '--report':
          options.report = String(value)
          break
        case '--durable-row-context':
          options.durableRowContext = String(value)
          break
        case '--trace-dir':
          options.traceDir = String(value)
          break
        case '--repeats':
          options.repeats = parseInteger(value, flag, { min: 1 })
          break
        case '--timeout':
          options.timeoutMs = parseInteger(value, flag, { min: 1 })
          break
        case '--arms':
          options.arms = String(value)
          break
        case '--agent-preset': {
          const preset = String(value).trim().toLowerCase()
          options.agent = resolveAgentPreset(preset)
          options.agentPreset = preset
          options.agentRaw = `preset:${preset}`
          break
        }
        case '--agent-command':
          options.agent = parseAgentCommand(value)
          options.agentPreset = null
          options.agentRaw = String(value)
          break
        case '--attempts':
          options.attempts = parseInteger(value, flag, { min: 1 })
          break
        case '--worktree-root':
          options.worktreeRoot = String(value)
          break
        case '--bank':
          options.bank = String(value)
          break
        case '--api-url':
          options.apiUrl = String(value)
          break
        case '--api-token':
          options.apiToken = String(value)
          break
        case '--fingerprint-out':
          options.fingerprintOut = String(value)
          break
        case '--verify-fingerprint':
          options.verifyFingerprint = String(value)
          break
        case '--assignment':
          options.assignment = String(value)
          break
        case '--primary':
          options.primary = parsePrimary(String(value))
          break
        case '--memory-baseline': {
          // The arm name is resolved against the selected matrix in main(), after
          // --arms is resolved: this parser does not know which arms will run.
          const baseline = String(value).trim()
          if (!baseline) throw new Error(`${flag} requires a non-empty arm name`)
          options.memoryBaseline = baseline
          break
        }
        case '--bootstraps':
          options.bootstraps = parseInteger(value, flag, { min: 1 })
          break
        case '--seed':
          options.seed = parseInteger(value, flag, { min: Number.MIN_SAFE_INTEGER })
          break
        case '--prices':
          options.prices = String(value)
          break
        case '--midr-threshold':
          options.midrThreshold = parseRate(value, flag)
          break
        case '--rubric-model': {
          const model = String(value).trim()
          if (!model) throw new Error(`${flag} requires a non-empty model id`)
          options.rubricModel = model
          options.rubricModelSource = flag
          break
        }
        case '--rubric-endpoint':
          options.rubricEndpoint = parseJudgeEndpoint(value, flag)
          options.rubricEndpointSource = flag
          break
        case '--rubric-api-key-env':
          options.rubricApiKeyEnv = parseEnvName(value, flag)
          break
        case '--rubric-timeout':
          options.rubricTimeoutMs = parseInteger(value, flag, { min: 1 })
          break
        default:
          throw new Error(`unknown argument: ${token}`)
      }
      continue
    }
    throw new Error(`unknown argument: ${token}`)
  }
  if (!options.help && !options.tasks) throw new Error('--tasks <file> is required')
  return options
}

function readJsonFile(file, label) {
  const target = resolve(file)
  let text
  try {
    text = readFileSync(target, 'utf8')
  } catch (error) {
    throw new Error(`cannot read ${label} ${target}: ${error && error.message ? error.message : error}`)
  }
  try {
    return { target, value: JSON.parse(text) }
  } catch (error) {
    throw new Error(`${label} ${target} is not valid JSON: ${error && error.message ? error.message : error}`)
  }
}

/** Normalize string, array, or object check commands using quote-aware parsing. */
export function normalizeCheck(check, label = 'task') {
  if (typeof check === 'string') {
    const parts = splitCommand(check.trim())
    if (parts.length === 0 || !parts[0]) throw new Error(`${label}.check must not be empty`)
    return { command: parts[0], args: parts.slice(1) }
  }
  if (Array.isArray(check)) {
    if (check.length === 0 || check.some((entry) => typeof entry !== 'string' || !entry)) {
      throw new Error(`${label}.check array must contain non-empty strings`)
    }
    return { command: check[0], args: check.slice(1) }
  }
  if (check && typeof check === 'object') {
    if (typeof check.command !== 'string' || !check.command.trim()) {
      throw new Error(`${label}.check.command must be a non-empty string`)
    }
    const args = check.args ?? []
    if (!Array.isArray(args) || args.some((entry) => typeof entry !== 'string')) {
      throw new Error(`${label}.check.args must be an array of strings`)
    }
    return { command: check.command, args }
  }
  throw new Error(`${label}.check must be a command string, an array, or {command, args}`)
}

function validateEnvObject(env, label) {
  if (env === null || env === undefined) return undefined
  if (typeof env !== 'object' || Array.isArray(env)) {
    throw new Error(`${label}.env must be an object`)
  }
  const result = {}
  for (const [key, value] of Object.entries(env)) {
    if (!key || key.includes('=') || key.includes('\0')) {
      throw new Error(`${label}.env has an invalid variable name ${JSON.stringify(key)}`)
    }
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      throw new Error(`${label}.env.${key} must be a string, number or boolean`)
    }
    result[key] = value
  }
  return result
}

/**
 * Expand `${VAR}` / `$VAR` references in a task path from the environment.
 *
 * A task-set template is committed (`eval/tasks.screening.json`,
 * `eval/tasks.confirm.json`) and points its checkouts at
 * `${DSH_EVAL_FIXTURE_ROOT}/<task>`: the same file then names the local fixture
 * repositories on any machine once that root is exported, without editing the
 * committed paths. An unset (or empty) variable is left literal instead of
 * throwing, so a missing root surfaces as `[cwd missing]` in `--dry-run` / a
 * failed run against an obviously unexpanded path — never as a silent read of
 * whatever directory happens to sit at the other spelling.
 *
 * Only `$` forms are expanded: a Windows path such as `C:\eval\fixture` and a
 * `%VAR%` cmd-style reference are kept byte-for-byte, and a single pass means an
 * expansion can never re-expand text that came out of the environment.
 *
 * @param {unknown} value raw task path
 * @param {object} [env] environment source (defaults to process.env)
 * @returns {unknown} expanded path, or the input untouched when not a string
 */
export function expandEnvVars(value, env = process.env) {
  if (typeof value !== 'string' || value === '') return value
  return value.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, braced, bare) => {
    const name = braced ?? bare
    const resolved = env ? env[name] : undefined
    return typeof resolved === 'string' && resolved !== '' ? resolved : match
  })
}

/**
 * Read and validate a task file. Returns the task array.
 *
 * `category` is optional but must name one of the five preregistered prototypes
 * (aliases are normalized, e.g. `stale_trap` -> `stale-trap`); an unknown value
 * fails here, before any worktree or agent run, because a set that cannot be read
 * against the protocol cannot produce gate evidence.
 *
 * @param {string} file task file path
 * @param {{env?: object}} [options] env source for `${VAR}` expansion (tests)
 */
export function readTasks(file, options = {}) {
  const envSource = options.env ?? process.env
  const { target, value: parsed } = readJsonFile(file, 'task file')
  const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.tasks) ? parsed.tasks : null
  if (!list) throw new Error(`task file ${target} must be an array or an object with a "tasks" array`)
  if (list.length === 0) throw new Error(`task file ${target} contains no tasks`)
  const ids = new Set()
  return list.map((raw, index) => {
    const label = `tasks[${index}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`${target}: ${label} must be an object`)
    }
    if (typeof raw.id !== 'string' || !raw.id.trim()) {
      throw new Error(`${target}: ${label}.id must be a non-empty string`)
    }
    const id = raw.id.trim()
    if (ids.has(id)) throw new Error(`${target}: duplicate task id ${JSON.stringify(id)}`)
    ids.add(id)
    if (typeof raw.prompt !== 'string' || !raw.prompt) {
      throw new Error(`${target}: task ${JSON.stringify(id)} needs a non-empty prompt`)
    }
    if (typeof raw.cwd !== 'string' || !raw.cwd.trim()) {
      throw new Error(`${target}: task ${JSON.stringify(id)} needs a non-empty cwd`)
    }
    const cwd = expandEnvVars(raw.cwd, envSource)
    if (raw.check === undefined || raw.check === null) {
      throw new Error(`${target}: task ${JSON.stringify(id)} needs a check command`)
    }
    const check = normalizeCheck(raw.check, `task ${JSON.stringify(id)}`)
    const env = validateEnvObject(raw.env, `task ${JSON.stringify(id)}`)
    let maxAttempts
    if (raw.maxAttempts !== undefined && raw.maxAttempts !== null) {
      if (!Number.isInteger(raw.maxAttempts) || raw.maxAttempts < 1) {
        throw new Error(`${target}: task ${JSON.stringify(id)} maxAttempts must be an integer >= 1`)
      }
      maxAttempts = raw.maxAttempts
    }
    // The taxonomy is load-time evidence, not advisory metadata: a misspelled
    // category would make the category MIDR gate read an empty bucket, so it is
    // refused here with the file, the task id and the allowed names.
    let category = null
    if (raw.category !== undefined && raw.category !== null) {
      category = normalizeCategory(raw.category)
      if (category !== null && !TASK_CATEGORIES.includes(category)) {
        throw new Error(
          `${target}: task ${JSON.stringify(id)} has unknown category ${JSON.stringify(raw.category)}; ` +
            `expected one of ${TASK_CATEGORIES.join(', ')}`,
        )
      }
    }
    let checkCwd
    if (raw.checkCwd !== undefined && raw.checkCwd !== null) {
      if (typeof raw.checkCwd !== 'string' || !raw.checkCwd.trim()) {
        throw new Error(`${target}: task ${JSON.stringify(id)} checkCwd must be a non-empty string`)
      }
      checkCwd = expandEnvVars(raw.checkCwd, envSource)
    }
    // A rubric is validated while the task file is loaded, before any worktree
    // or agent run: a typo in a criterion id must not be discovered after
    // spending an experiment. Rubric scoring itself stays advisory.
    let rubric
    if (raw.rubric !== undefined && raw.rubric !== null) {
      try {
        rubric = normalizeRubric(raw.rubric, `task ${JSON.stringify(id)}.rubric`)
      } catch (error) {
        throw new Error(`${target}: ${error && error.message ? error.message : String(error)}`, {
          cause: error,
        })
      }
    }
    const task = {
      ...raw,
      id,
      cwd,
      check,
      ...(env ? { env } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(checkCwd !== undefined ? { checkCwd } : {}),
      ...(rubric ? { rubric } : {}),
    }
    // Store only the canonical category. A missing/empty value stays absent (the
    // audit reports it); an alias never survives into the report, so the gate
    // reads exactly the five published names.
    if (category) task.category = category
    else delete task.category
    return task
  })
}

function validateArms(arms, label) {
  if (!Array.isArray(arms) || arms.length === 0) {
    throw new Error(`${label} must contain a non-empty arms array`)
  }
  const names = new Set()
  return arms.map((raw, index) => {
    const itemLabel = `${label} arms[${index}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`${itemLabel} must be an object`)
    }
    if (typeof raw.name !== 'string' || !raw.name.trim()) {
      throw new Error(`${itemLabel}.name must be a non-empty string`)
    }
    const name = raw.name.trim()
    if (names.has(name)) throw new Error(`${label}: duplicate arm name ${JSON.stringify(name)}`)
    names.add(name)
    return {
      ...raw,
      name,
      env: validateEnvObject(raw.env, itemLabel) ?? {},
    }
  })
}

let exampleArmsCache = null

function exampleArms() {
  if (exampleArmsCache) return exampleArmsCache
  const { value } = readJsonFile(EXAMPLE_ARMS_FILE, 'example arms file')
  const arms = Array.isArray(value) ? value : value && Array.isArray(value.arms) ? value.arms : null
  if (!arms) {
    throw new Error(`${EXAMPLE_ARMS_FILE} must contain an "arms" array`)
  }
  exampleArmsCache = validateArms(arms, EXAMPLE_ARMS_FILE)
  return exampleArmsCache
}

/**
 * Resolve --arms: null => default arms, CSV names => eval/arms.example.json,
 * a path => JSON arms file, inline JSON array => parsed directly.
 * Returns {arms, source}.
 */
export function resolveArms(spec) {
  if (spec === null || spec === undefined) {
    return { arms: DEFAULT_ARMS.map((arm) => ({ ...arm })), source: { kind: 'default' } }
  }
  const text = String(spec).trim()
  // An explicitly empty value (`--arms ""`, or whitespace) must not silently run
  // the default matrix: report the mistake instead of measuring other arms.
  if (!text) throw new Error('--arms requires a non-empty value')
  if (text.startsWith('[')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`--arms inline JSON must be an array: ${error.message}`)
    }
    return { arms: validateArms(parsed, '--arms inline JSON'), source: { kind: 'inline' } }
  }
  const looksLikePath = /[\\/]/.test(text) || /\.json$/i.test(text)
  const candidate = resolve(text)
  if (existsSync(candidate)) {
    const { value } = readJsonFile(candidate, 'arms file')
    const arms = Array.isArray(value) ? value : value && Array.isArray(value.arms) ? value.arms : null
    if (!arms) throw new Error(`arms file ${candidate} must contain an "arms" array`)
    return { arms: validateArms(arms, candidate), source: { kind: 'file', path: candidate } }
  }
  if (looksLikePath) {
    throw new Error(`arms file ${candidate} does not exist`)
  }
  const matrix = exampleArms()
  const names = text.split(',').map((name) => name.trim()).filter(Boolean)
  if (names.length === 0) throw new Error('--arms CSV contains no arm names')
  const byName = new Map(matrix.map((arm) => [arm.name, arm]))
  const selected = names.map((name) => {
    const arm = byName.get(name)
    if (!arm) {
      throw new Error(
        `unknown arm ${JSON.stringify(name)} in --arms CSV; available in ${EXAMPLE_ARMS_FILE}: ` +
          matrix.map((entry) => entry.name).join(', '),
      )
    }
    return { ...arm, env: { ...arm.env } }
  })
  const unique = new Set(selected.map((arm) => arm.name))
  if (unique.size !== selected.length) throw new Error('--arms CSV contains duplicate arm names')
  return { arms: selected, source: { kind: 'csv', path: EXAMPLE_ARMS_FILE, names } }
}

/** Read a price file: {inputPerMTok,...} or {prices:{...}}. */
export function readPrices(file) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('--prices requires a file path')
  const { target, value } = readJsonFile(file, 'price file')
  const raw = value && typeof value === 'object' && value.prices && typeof value.prices === 'object' ? value.prices : value
  try {
    return stats.normalizePrices(raw)
  } catch (error) {
    throw new Error(`price file ${target} is invalid: ${error.message}`)
  }
}

function detectRepo(tasks) {
  for (const task of tasks) {
    const repo = repoRootOf(task.cwd)
    if (repo) return { repo, taskId: task.id, source: 'task' }
  }
  const cwdRepo = repoRootOf(process.cwd())
  return { repo: cwdRepo || process.cwd(), taskId: null, source: cwdRepo ? 'cwd' : 'cwd-nonrepo' }
}

function isOutsidePath(relPath) {
  return relPath === '..' || relPath.startsWith(`..${sep}`) || isAbsolute(relPath)
}

/**
 * Path of `dir` inside `repoRoot` ('' for the repository root), or null when it
 * is outside. Git can report the canonical toplevel while the caller typed a
 * different spelling (symlinked cwd, Windows 8.3 short name), so an apparent
 * escape is retried on real paths before it is rejected.
 */
function relativeToRepo(repoRoot, dir) {
  let relPath = relative(repoRoot, dir)
  if (!isOutsidePath(relPath)) return relPath
  try {
    relPath = relative(realpathSync.native(repoRoot), realpathSync.native(dir))
  } catch {
    return null
  }
  return isOutsidePath(relPath) ? null : relPath
}

function buildEnvForRun(task, arm, attempt, previousAttempt = null) {
  const env = { ...process.env }
  let retainDeclared = false
  for (const source of [task.env, arm.env]) {
    if (!source) continue
    if (Object.prototype.hasOwnProperty.call(source, 'HINDSIGHT_RETAIN_SESSIONS')) retainDeclared = true
    for (const [key, value] of Object.entries(source)) env[key] = String(value)
  }
  env.HINDSIGHT_HARNESS = 'eval'
  env.HINDSIGHT_ARM = arm.name
  env.HINDSIGHT_ATTEMPT = String(attempt)
  if (attempt > 1 && previousAttempt) {
    if (previousAttempt.failureSignature) {
      env.HINDSIGHT_EVAL_PREV_SIGNATURE = String(previousAttempt.failureSignature)
    }
    const rawDetail = [previousAttempt.error, previousAttempt.note].filter(Boolean).join('\n').trim()
    if (rawDetail) env.HINDSIGHT_EVAL_PREV_FAILURE = rawDetail.slice(0, 4000)
  } else {
    delete env.HINDSIGHT_EVAL_PREV_SIGNATURE
    delete env.HINDSIGHT_EVAL_PREV_FAILURE
  }
  // A/B arms must see a frozen bank: background consolidation between arms would
  // silently change the treatment. Arms that genuinely need retain can opt back
  // in through task.env/arm.env, which is recorded in the arm definition.
  if (!retainDeclared) env.HINDSIGHT_RETAIN_SESSIONS = 'false'
  return env
}

function clipTail(text, limit = 2000) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (!value) return null
  return value.length > limit ? `...${value.slice(-limit)}` : value
}

function killTree(child) {
  if (!child || child.pid === undefined || child.pid === null) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    // Best effort: the process may already be gone.
  }
}

/**
 * Capture the newest MAX_CAPTURE_BYTES bytes of one stream.
 *
 * The old cap compared a decoded string's `.length`, which counts UTF-16 code
 * units: multi-byte output (agent transcripts are not ASCII) could exceed the
 * byte budget by 2-3x. Raw chunks are capped by byte length and decoded once,
 * after the process finished.
 */
function byteTail() {
  const chunks = []
  let bytes = 0
  const push = (chunk) => {
    chunks.push(chunk)
    bytes += chunk.length
    while (bytes > MAX_CAPTURE_BYTES) {
      const overflow = bytes - MAX_CAPTURE_BYTES
      const head = chunks[0]
      if (head.length <= overflow) {
        chunks.shift()
        bytes -= head.length
      } else {
        chunks[0] = head.subarray(overflow)
        bytes -= overflow
      }
    }
  }
  const toString = () => (chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '')
  return { push, toString }
}

function spawnErrorMessage(error, command) {
  if (error && error.code === 'ENOENT') return `command not found: ${command}`
  return error && error.message ? error.message : String(error)
}

/**
 * Whether Windows can resolve `command` at all. Node's spawn only appends
 * `.exe` (CreateProcess), so a `.cmd` shim such as the default `claude`
 * launcher looks missing; `where.exe` searches PATHEXT, which tells a shim
 * apart from a genuinely absent command. Only consulted after an ENOENT.
 */
function resolvesOnWindows(command) {
  try {
    const result = spawnSync('where.exe', [command], { stdio: 'ignore', windowsHide: true })
    return result.status === 0
  } catch {
    return false
  }
}

/**
 * Spawn one process with prompt on stdin, capture capped stdout/stderr, and
 * settle exactly once on close/error/timeout. Never rejects.
 *
 * On Windows a bare command such as the `claude` default is often a `.cmd` shim,
 * which CreateProcess cannot start: the first spawn fails with ENOENT and one
 * retry through the command shell is what makes the default agent work. A
 * command that `where.exe` cannot find is not retried, so it still reports
 * `command not found` instead of a confusing shell exit code.
 */
function runProcess(command, args, { cwd, env, stdin = null, timeoutMs } = {}) {
  return new Promise((resolveProcess) => {
    const startedAt = Date.now()
    const stdoutCapture = byteTail()
    const stderrCapture = byteTail()
    let settled = false
    let timedOut = false
    let timeoutHandle = null
    let child = null
    let retriedThroughShell = false
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timeoutHandle) clearTimeout(timeoutHandle)
      const durationMs = Date.now() - startedAt
      resolveProcess({
        command,
        args,
        stdout: stdoutCapture.toString(),
        stderr: stderrCapture.toString(),
        durationMs,
        timedOut,
        ...result,
      })
    }
    const start = (shell) => {
      let current
      try {
        current = spawn(command, args, {
          cwd,
          env,
          shell,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        finish({ error: spawnErrorMessage(error, command), exitCode: null, signal: null })
        return
      }
      child = current
      current.stdout.on('data', (chunk) => stdoutCapture.push(chunk))
      current.stderr.on('data', (chunk) => stderrCapture.push(chunk))
      current.on('error', (error) => {
        // A stale failed spawn must not settle the run once a retry is active.
        if (current !== child) return
        if (process.platform === 'win32' && !retriedThroughShell && error && error.code === 'ENOENT') {
          retriedThroughShell = true
          if (resolvesOnWindows(command)) {
            start(true)
            return
          }
        }
        finish({ error: spawnErrorMessage(error, command), exitCode: null, signal: null })
      })
      current.on('close', (code, signal) => {
        if (current !== child) return
        finish({ error: null, exitCode: code, signal })
      })
      current.stdin.on('error', () => {
        // EPIPE: the agent exited without reading stdin. The exit code decides.
      })
      if (timeoutHandle) clearTimeout(timeoutHandle)
      timeoutHandle = setTimeout(() => {
        timedOut = true
        killTree(current)
      }, timeoutMs)
      if (stdin === null || stdin === undefined) current.stdin.end()
      else current.stdin.end(stdin)
    }
    start(false)
  })
}

function tokenNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function usageFromObject(parsed) {
  const candidates = [
    parsed && parsed.usage,
    parsed && parsed.result && parsed.result.usage,
    parsed && parsed.message && parsed.message.usage,
    parsed && parsed.stats && parsed.stats.usage,
  ]
  for (const usage of candidates) {
    if (!usage || typeof usage !== 'object') continue
    const cacheRead = tokenNumber(usage.cache_read_input_tokens)
      ?? tokenNumber(usage.prompt_cache_hit_tokens)
      ?? tokenNumber(usage.cached_input_tokens)
      ?? tokenNumber(usage.cachedInputTokens)
      ?? tokenNumber(usage.prompt_tokens_details?.cached_tokens)
    const cacheWrite = tokenNumber(usage.cache_creation_input_tokens)
      ?? tokenNumber(usage.cacheCreationInputTokens)
    const output = tokenNumber(usage.output_tokens)
      ?? tokenNumber(usage.completion_tokens)
      ?? tokenNumber(usage.outputTokens)
    const totalRaw = tokenNumber(usage.total_tokens) ?? tokenNumber(usage.totalTokens)

    // Anthropic `input_tokens` excludes cached tokens; DeepSeek `prompt_cache_miss_tokens`
    // gives uncached input directly, whereas OpenAI/Codex `prompt_tokens` includes
    // cached tokens so subtract `cacheRead` to avoid double-counting cached reads.
    let input = tokenNumber(usage.input_tokens)
    if (input === null) input = tokenNumber(usage.prompt_cache_miss_tokens)
    if (input === null) {
      const promptTokens = tokenNumber(usage.prompt_tokens)
      if (promptTokens !== null) input = Math.max(0, promptTokens - (cacheRead ?? 0))
    }
    if (input === null) input = tokenNumber(usage.inputTokens)

    if (input === null && output === null && cacheRead === null && cacheWrite === null && totalRaw === null) {
      continue
    }
    const normalized = {
      input: input ?? 0,
      output: output ?? 0,
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
    }
    let tokens = totalRaw
    if (tokens === null) tokens = normalized.input + normalized.output
    const usageTotal = normalized.input + normalized.output + normalized.cacheRead + normalized.cacheWrite
    if ((tokens === null || tokens === 0) && usageTotal > 0) tokens = usageTotal
    return { usage: normalized, tokens }
  }
  for (const key of ['total_tokens', 'tokens']) {
    const total = tokenNumber(parsed && parsed[key])
    if (total !== null) return { usage: null, tokens: total }
  }
  return null
}

/** Parse usage from the last JSON line (or a multi-line JSON object) on stdout; returns {usage, tokens}. */
export function parseUsage(stdout) {
  const text = typeof stdout === 'string' ? stdout : ''
  const lines = text.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line.startsWith('{')) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const found = usageFromObject(parsed)
    if (found) return found
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      const found = usageFromObject(parsed)
      if (found) return found
    } catch {
      // Output is not valid JSON.
    }
  }
  return { usage: null, tokens: null }
}

function stripOverriddenKeys(section, keys) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return
  for (const key of keys) delete section[key]
}

function prepareIsolatedConfigKeys(baseEnv, overrideEnv) {
  // Experiment knobs the operator may have turned on in their profile. An arm
  // that does not name them must run the default, not the operator's current
  // choice, or the control arm silently becomes a treatment.
  const overriddenKeys = new Set([
    'retrievalPolicy',
    'unifiedDeadline',
    'hierarchyReadAhead',
    'hierarchyEvidenceFloorPct',
    'hierarchyEvidenceRank',
    'hierarchyEvidenceNegation',
  ])
  for (const [envName, value] of Object.entries(overrideEnv ?? {})) {
    if (value === undefined) continue
    const configKey = ENV_TO_CONFIG_KEY[envName]
    if (configKey) overriddenKeys.add(configKey)
  }
  if (overriddenKeys.size === 0) return { env: {}, dir: null }
  const sourceFile = baseEnv.HINDSIGHT_CONFIG || configPath()
  if (!existsSync(sourceFile)) return { env: {}, dir: null }
  let parsed
  try {
    const raw = JSON.parse(readFileSync(sourceFile, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { env: {}, dir: null }
    parsed = raw
  } catch {
    return { env: {}, dir: null }
  }
  stripOverriddenKeys(parsed, overriddenKeys)
  for (const container of ['harnesses', 'paths', 'banks']) {
    const map = parsed[container]
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    for (const section of Object.values(map)) {
      stripOverriddenKeys(section, overriddenKeys)
      if (container === 'harnesses' && section && typeof section === 'object' && !Array.isArray(section)) {
        for (const nested of ['paths', 'banks']) {
          const sub = section[nested]
          if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue
          for (const subSection of Object.values(sub)) stripOverriddenKeys(subSection, overriddenKeys)
        }
      }
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'tuner-ab-cfg-'))
  const target = join(dir, 'hindsight-config.json')
  writeFileSync(target, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return { env: { HINDSIGHT_CONFIG: target }, dir }
}

/** Create the per-run agent + check runner, isolating HINDSIGHT_CONFIG keys overridden by arm/task env. */
export function createRunner(options) {
  // Rubric scoring is opt-in at the runner boundary: a task may declare a
  // rubric, but nothing is judged unless a judge function was injected here.
  // This keeps `--no-rubric` (and a library caller with no judge) a pure
  // no-op: the row simply carries no `rubric` field.
  const rubricJudge = typeof options.rubricJudge === 'function' ? options.rubricJudge : null
  const rubricStrict = options.rubricStrict === true
  // v0.29 trace capture. `traceDir` is already an absolute directory resolved by
  // main(); `traceCapture` is a shared counter the CLI folds into
  // report.trace.captureErrors. Both are absent (null) unless --trace-dir was
  // passed, which keeps every other run byte-identical.
  const traceDir = typeof options.traceDir === 'string' && options.traceDir.trim() !== ''
    ? options.traceDir.trim()
    : null
  const traceCapture = options.traceCapture && typeof options.traceCapture === 'object'
    ? options.traceCapture
    : null
  return async function runTask({ task, arm, attempt, previousAttempts, worktree }) {
    // A task may point at a subdirectory of its repository; the worktree is a
    // fresh checkout of the whole repo, so run relative to the recorded offset
    // instead of dropping the subdirectory.
    const cwd = worktree ? join(worktree.path, worktree.rel ?? '') : resolve(task.cwd)
    if (options.resetBetweenAttempts && attempt > 1 && worktree) {
      resetWorktree(worktree)
    }
    const previousAttempt = Array.isArray(previousAttempts) && previousAttempts.length > 0
      ? previousAttempts[previousAttempts.length - 1]
      : null
    const baseEnv = buildEnvForRun(task, arm, attempt, previousAttempt)
    const armSetsConfig = arm?.env && Object.prototype.hasOwnProperty.call(arm.env, 'HINDSIGHT_CONFIG')
    const effectiveOverrides = {
      HINDSIGHT_HARNESS: baseEnv.HINDSIGHT_HARNESS,
      HINDSIGHT_RETAIN_SESSIONS: baseEnv.HINDSIGHT_RETAIN_SESSIONS,
      ...task.env,
      ...arm.env,
    }
    const isolated = armSetsConfig
      ? { env: {}, dir: null }
      : prepareIsolatedConfigKeys(baseEnv, effectiveOverrides)
    // Trace capture must be attached AFTER the isolated config env so the agent
    // and its check see the same directory the eval run owns. attachTraceEnv is
    // a no-op copy when tracing is off.
    const env = attachTraceEnv({ ...baseEnv, ...isolated.env }, traceDir)
    const usesHintWrapper = options.agent.some((part) => /(?:claude-hint|openai-compatible)(?:\.[cm]?js)?$/i.test(String(part)))
    const stdinPrompt = !usesHintWrapper && env.HINDSIGHT_EVAL_HINT
      ? hintedPrompt(task.prompt, env.HINDSIGHT_EVAL_HINT, {
          prevFailure: env.HINDSIGHT_EVAL_PREV_FAILURE,
          prevSignature: env.HINDSIGHT_EVAL_PREV_SIGNATURE,
        })
      : task.prompt
    try {
      const agentResult = await runProcess(options.agent[0], options.agent.slice(1), {
        cwd,
        env,
        stdin: stdinPrompt,
        timeoutMs: options.timeoutMs,
      })
      const usage = parseUsage(agentResult.stdout)
      // A missing/unparsable session id never fails the attempt: outcome
      // attribution is observational and the row simply stays unjoined.
      const captureTrajectory = Boolean(env.HINDSIGHT_EVAL_TRAJECTORY_DIR)
      const sessionId = traceDir || captureTrajectory ? parseAgentSessionId(agentResult.stdout) : null
      if (traceDir && traceCapture) {
        if (sessionId) traceCapture.sessions = (traceCapture.sessions ?? 0) + 1
        else traceCapture.errors = (traceCapture.errors ?? 0) + 1
      }
      const base = {
        tokens: usage.tokens,
        usage: usage.usage,
        durationMs: agentResult.durationMs,
        ...((traceDir || captureTrajectory) && sessionId ? { sessionId } : {}),
      }
      if (agentResult.timedOut) {
        return {
          ...base,
          passed: false,
          failureSignature: 'timeout',
          error: `agent timed out after ${options.timeoutMs}ms`,
          note: clipTail(agentResult.stderr) || clipTail(agentResult.stdout),
        }
      }
      if (agentResult.error) {
        return {
          ...base,
          passed: false,
          failureSignature: 'spawn-error',
          error: agentResult.error,
          note: clipTail(agentResult.stderr),
        }
      }
      if (agentResult.exitCode !== 0) {
        const code = agentResult.exitCode === null ? agentResult.signal : agentResult.exitCode
        return {
          ...base,
          passed: false,
          failureSignature: `agent-exit-${code}`,
          error: `agent exited with ${code}`,
          note: clipTail(agentResult.stderr) || clipTail(agentResult.stdout),
        }
      }

      const check = task.check
      if (!check || typeof check !== 'object' || Array.isArray(check) || typeof check.command !== 'string') {
        throw new Error(`task ${task.id} has an unnormalized check command`)
      }
      const checkCwd = task.checkCwd ? resolve(cwd, task.checkCwd) : cwd
      const checkResult = await runProcess(check.command, check.args ?? [], {
        cwd: checkCwd,
        env,
        stdin: null,
        timeoutMs: options.timeoutMs,
      })
      const durationMs = agentResult.durationMs + checkResult.durationMs
      if (checkResult.timedOut || checkResult.error || checkResult.exitCode !== 0) {
        let failureSignature
        let error
        if (checkResult.timedOut) {
          failureSignature = 'check-timeout'
          error = `check timed out after ${options.timeoutMs}ms`
        } else if (checkResult.error) {
          failureSignature = 'check-spawn-error'
          error = checkResult.error
        } else {
          failureSignature = `check-exit-${checkResult.exitCode}`
          error = `check failed with exit code ${checkResult.exitCode}`
        }
        return {
          ...base,
          durationMs,
          passed: false,
          failureSignature,
          error,
          note: clipTail(checkResult.stderr) || clipTail(checkResult.stdout),
        }
      }
      // The deterministic check passed, so the row is a pass. From here on the
      // rubric is advisory: a low rubric score never flips `passed`, and a judge
      // failure only fails the attempt when --rubric-strict asked for it.
      let rubric = null
      if (task.rubric && rubricJudge) {
        let rubricResult
        try {
          rubricResult = await scoreRubric({
            rubric: task.rubric,
            task,
            agentOutput: agentResult.stdout,
            judge: rubricJudge,
            check: {
              command: check.command,
              args: check.args ?? [],
              passed: true,
              exitCode: checkResult.exitCode ?? 0,
            },
            workspace: cwd,
          })
        } catch (error) {
          // scoreRubric promises to never throw; this guard keeps a future bug
          // from turning a rubric problem into a deterministic failure.
          rubricResult = { scored: false, error: error && error.message ? error.message : String(error) }
        }
        rubric = rubricResult
        if (rubricResult.scored === false && rubricStrict) {
          return {
            ...base,
            durationMs,
            passed: false,
            failureSignature: 'rubric-judge-error',
            error: `rubric judge failed: ${rubricResult.error}`,
            rubric: rubricResult,
          }
        }
      }
      const outcome = { ...base, durationMs, passed: true }
      if (rubric) outcome.rubric = rubric
      return outcome
    } finally {
      if (isolated.dir) {
        try {
          rmSync(isolated.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
        } catch {
          // Best-effort scratch config cleanup.
        }
      }
    }
  }
}

function createWorktreeHooks(options, state) {
  const root = options.worktreeRoot ? resolve(options.worktreeRoot) : undefined
  return {
    async prepareRun({ task, arm, repeat }) {
      if (!options.isolate) return { worktree: null, isolated: false, repo: null }
      let repo
      try {
        repo = repoRootOf(task.cwd)
      } catch (error) {
        throw new Error(`task ${task.id}: cannot inspect git repository at ${task.cwd}: ${error.message}`)
      }
      if (!repo) return { worktree: null, isolated: false, repo: null }
      const rel = relativeToRepo(repo, resolve(task.cwd))
      if (rel === null) {
        throw new Error(
          `task ${task.id}: cwd ${resolve(task.cwd)} is outside the detected git repository ${repo}`,
        )
      }
      const handle = createWorktree({
        repo,
        root,
        name: `${task.id}-${arm.name}-r${repeat + 1}`,
      })
      // Carry the task's offset inside the repo so the runner can start in the
      // matching subdirectory of the worktree rather than its root.
      handle.rel = rel
      try {
        verifyWorktree(handle)
      } catch (error) {
        try {
          disposeWorktree(handle)
        } catch {
          // Keep the verification error as the useful one.
        }
        throw error
      }
      state.handles.push(handle)
      state.worktrees.push({
        taskId: task.id,
        arm: arm.name,
        repeat,
        path: handle.path,
        repo: handle.repo,
        baseSha: handle.baseSha,
        rel: rel || null,
        cwd: join(handle.path, rel),
      })
      return { worktree: handle, isolated: true, repo: handle.repo }
    },
    async finishRun({ task, arm, repeat, worktree }) {
      if (!worktree) return
      if (options.keepWorktrees) return
      try {
        disposeWorktree(worktree)
      } catch (error) {
        state.cleanupErrors.push({
          taskId: task.id,
          arm: arm.name,
          repeat,
          path: worktree.path,
          message: error && error.message ? error.message : String(error),
        })
      }
    },
  }
}

function resolveConfiguredBank(options, repoInfo) {
  const cfgTarget = options.fromConfig ? resolveRuntimeTarget(repoInfo.repo) : null
  const resolved = resolveBank({
    apiUrl: options.apiUrl ?? (cfgTarget ? cfgTarget.server.apiUrl : null),
    bank: options.bank ?? (cfgTarget ? cfgTarget.resolution.bank : null),
    token: options.apiToken ?? (cfgTarget ? cfgTarget.server.token : null),
    repo: repoInfo.repo,
  })
  return {
    cfgTarget,
    resolved: {
      ...resolved,
      source: {
        ...resolved.source,
        token: !options.apiToken && cfgTarget?.server?.tokenSet ? 'config' : resolved.source.token,
      },
    },
  }
}

async function prepareBank(options, tasks) {
  const repoInfo = detectRepo(tasks)
  const { cfgTarget, resolved } = resolveConfiguredBank(options, repoInfo)
  const info = {
    apiUrl: resolved.apiUrl,
    bankId: resolved.bank,
    tokenSource: resolved.source.token,
    repo: repoInfo.repo,
    repoSource: repoInfo.source,
    verified: false,
    freshBank: Boolean(options.freshBank),
    fromConfig: Boolean(options.fromConfig),
    fingerprint: null,
    capturedAt: null,
    expectedFingerprint: null,
    fingerprintFile: null,
    capabilities: null,
  }
  if (options.verifyFingerprint) {
    const expected = readFingerprint(options.verifyFingerprint)
    info.expectedFingerprint = expected.fingerprint
    info.strict = isStrictFingerprint(expected)
    info.partial = expected.partial === true
    info.coverage = expected.coverage ?? null
    if (options.strictFingerprint && !info.strict) {
      throw new Error(
        `--strict-fingerprint was requested but ${options.verifyFingerprint} is a legacy tree+stats ` +
          'fingerprint: recapture it with --fingerprint-out <file> --strict-fingerprint, otherwise ' +
          'a page body could change without the frozen bank noticing',
      )
    }
    if (!options.apiUrl) info.apiUrl = expected.apiUrl ?? info.apiUrl
    if (!options.bank) info.bankId = expected.bankId ?? info.bankId
  }
  if (options.dryRun) return { info, fingerprint: null, resolved }

  let fingerprint = null
  if (options.verifyFingerprint) {
    const expected = readFingerprint(options.verifyFingerprint)
    fingerprint = await assertFrozen(expected, {
      apiUrl: options.apiUrl ?? (cfgTarget ? resolved.apiUrl : undefined),
      bank: options.bank ?? (cfgTarget ? resolved.bank : undefined),
      token: options.apiToken ?? (cfgTarget ? resolved.token ?? undefined : undefined),
    })
    info.verified = true
    info.apiUrl = fingerprint.apiUrl
    info.bankId = fingerprint.bankId
  } else if (options.fingerprintOut) {
    fingerprint = await captureFingerprint({
      apiUrl: options.apiUrl ?? (cfgTarget ? resolved.apiUrl : undefined),
      bank: options.bank ?? (cfgTarget ? resolved.bank : undefined),
      token: options.apiToken ?? (cfgTarget ? resolved.token ?? undefined : undefined),
      repo: repoInfo.repo,
      strict: options.strictFingerprint === true,
      // A strict capture is allowed to be partial only when the operator asked:
      // a partial snapshot is honest evidence, but it must never be recorded as
      // a complete frozen bank.
      requireComplete: options.fingerprintAllowPartial !== true,
      repository: repoInfo.repo ? { repo: repoInfo.repo } : undefined,
    })
    info.apiUrl = fingerprint.apiUrl
    info.bankId = fingerprint.bankId
  }
  if (fingerprint) {
    info.fingerprint = fingerprint.fingerprint
    info.capturedAt = fingerprint.capturedAt
    info.strict = isStrictFingerprint(fingerprint)
    info.partial = fingerprint.partial === true
    info.coverage = fingerprint.coverage ?? null
    info.rootHash = fingerprint.rootHash ?? null
    if (options.fingerprintOut) {
      info.fingerprintFile = writeFingerprint(options.fingerprintOut, fingerprint)
    }
    if (info.partial) {
      const unreadable = fingerprint.coverage?.pageBodies === 'partial'
        ? fingerprint.coverage?.unreadablePages?.length
        : null
      process.stderr.write(
        'eval: warning: strict snapshot is PARTIAL' +
          (Number.isInteger(unreadable) ? ` (${unreadable} page body(ies) unreadable)` : '') +
          '; the run can continue, but its frozen-bank evidence is partial, never a complete proof\n',
      )
    }
  }
  if (options.probeCapabilities) {
    info.capabilities = await probeCapabilities({
      apiUrl: info.apiUrl,
      token: options.apiToken ?? undefined,
    })
  }
  return { info, fingerprint, resolved }
}

/**
 * The rubric judge is usable only when both a model and an endpoint were
 * resolved (CLI flags or env). The API key is optional: a local
 * OpenAI-compatible server usually has no bearer auth.
 */
function rubricJudgeConfigured(options) {
  return Boolean(options.rubricModel && options.rubricEndpoint)
}

/** Dry-run plan block: what rubric scoring would do, without contacting anything. */
function buildRubricPlan(options, tasks) {
  const declared = tasks.filter((task) => task.rubric)
  return {
    declared: declared.length,
    declaredTaskIds: declared.map((task) => task.id),
    enabled: !options.noRubric && rubricJudgeConfigured(options),
    disabledByFlag: Boolean(options.noRubric),
    judgeConfigured: rubricJudgeConfigured(options),
    model: options.rubricModel ?? null,
    modelSource: options.rubricModelSource ?? null,
    endpoint: options.rubricEndpoint ?? null,
    endpointSource: options.rubricEndpointSource ?? null,
    apiKeyEnv: options.rubricApiKeyEnv,
    strict: Boolean(options.rubricStrict),
    timeoutMs: options.rubricTimeoutMs,
    agentOutputLimit: DEFAULT_MAX_OUTPUT_CHARS,
  }
}

/**
 * Build the judge for a real experiment. Returns `null` when rubric scoring is
 * disabled or no judge is configured: callers then leave rows without a rubric
 * field (advisory scoring is skipped, never silently turned into a failure).
 */
function resolveRubricJudge(options, env = process.env) {
  if (options.noRubric) return null
  if (typeof options.rubricJudge === 'function') return options.rubricJudge
  if (!rubricJudgeConfigured(options)) return null
  const apiKey = envString(env, options.rubricApiKeyEnv)
  return createHttpJudge({
    endpoint: options.rubricEndpoint,
    model: options.rubricModel,
    apiKey,
    timeoutMs: options.rubricTimeoutMs,
  })
}

function buildPlan(options, tasks, armsResult, resolved, repoInfo, assignmentManifest = null) {
  const worktreeRoot = options.worktreeRoot ? resolve(options.worktreeRoot) : null
  const armList = armsResult.arms
  const plannedRuns = assignmentManifest
    ? assignmentManifest.assignments.length
    : tasks.length * armList.length * options.repeats
  let maxAgentInvocations = 0
  if (assignmentManifest) {
    const tasksById = new Map(tasks.map((task) => [task.id, task]))
    for (const entry of assignmentManifest.assignments) {
      const task = tasksById.get(entry.taskId)
      maxAgentInvocations += task ? (task.maxAttempts ?? options.attempts) : options.attempts
    }
  } else {
    for (const task of tasks) {
      maxAgentInvocations += (task.maxAttempts ?? options.attempts) * armList.length * options.repeats
    }
  }
  const taskPlans = tasks.map((task) => {
    let repo = null
    let cwdRel = null
    if (options.isolate) {
      repo = repoRootOf(task.cwd)
      if (repo) cwdRel = relativeToRepo(repo, resolve(task.cwd))
    }
    return {
      id: task.id,
      // Carried into the plan so a dry run shows what the category audit and the
      // per-category MIDR gate will see for each task.
      category: task.category ?? null,
      cwd: resolve(task.cwd),
      cwdExists: existsSync(task.cwd),
      cwdRel: cwdRel || null,
      maxAttempts: task.maxAttempts ?? options.attempts,
      isolated: Boolean(options.isolate && repo),
      repo,
      // Presence only: the plan never calls a judge, it just shows that a rubric
      // would be scored and how many criteria it declares.
      rubric: task.rubric
        ? { criteria: task.rubric.criteria.length, passScore: task.rubric.passScore }
        : null,
    }
  })
  const bankPlan = {
    apiUrl: resolved.apiUrl,
    bankId: resolved.bank,
    tokenSource: resolved.source.token,
    fromConfig: Boolean(options.fromConfig),
    freshBank: Boolean(options.freshBank),
    verify: options.verifyFingerprint ? resolve(options.verifyFingerprint) : null,
    fingerprintOut: options.fingerprintOut ? resolve(options.fingerprintOut) : null,
    strict: Boolean(options.strictFingerprint),
    allowPartial: Boolean(options.fingerprintAllowPartial),
    expectedFingerprint: null,
    expectedFormat: null,
  }
  if (options.verifyFingerprint) {
    const expected = readFingerprint(options.verifyFingerprint)
    bankPlan.expectedFingerprint = expected.fingerprint
    bankPlan.expectedFormat = expected.format ?? 'dsh-hindsight-tuner/bank-fingerprint@2'
    bankPlan.strict = isStrictFingerprint(expected)
    bankPlan.allowPartial = expected.partial === true
    if (options.strictFingerprint && !bankPlan.strict) {
      throw new Error(
        `--strict-fingerprint was requested but ${options.verifyFingerprint} is a legacy tree+stats ` +
          'fingerprint: recapture it with --fingerprint-out <file> --strict-fingerprint',
      )
    }
    if (!options.apiUrl) bankPlan.apiUrl = expected.apiUrl ?? bankPlan.apiUrl
    if (!options.bank) bankPlan.bankId = expected.bankId ?? bankPlan.bankId
  }
  return {
    tasksFile: resolve(options.tasks),
    armsSource: armsResult.source,
    arms: armList.map((arm) => ({
      name: arm.name,
      label: arm.label ?? null,
      env: arm.env ?? {},
      // Arm gates are declared in the arms file; carry them into the plan so a
      // dry run shows setup that environment variables alone cannot express.
      hint: arm.hint ?? null,
      requires: Array.isArray(arm.requires) ? arm.requires : [],
    })),
    tasks: taskPlans,
    repeats: options.repeats,
    attemptsDefault: options.attempts,
    plannedRuns,
    maxAgentInvocations,
    assignment: assignmentManifest
      ? {
          file: resolve(options.assignment),
          schema: assignmentManifest.schema,
          seed: assignmentManifest.seed,
          design: assignmentManifest.design,
          assignedRuns: assignmentManifest.assignments.length,
        }
      : null,
    memoryBaseline: options.memoryBaseline ?? null,
    strictTaskSet: Boolean(options.strictTaskSet),
    rubric: buildRubricPlan(options, tasks),
    isolation: {
      enabled: options.isolate,
      worktreeRoot,
      keepWorktrees: options.keepWorktrees,
      resetBetweenAttempts: options.resetBetweenAttempts,
    },
    // Additive v0.29 block; null when --trace-dir was not requested. A dry run
    // shows the planned absolute directory but creates nothing.
    trace: traceReportMetadata(options.resolvedTraceDir, 0),
    bank: bankPlan,
    prices: options.prices ? resolve(options.prices) : null,
    costUnit: options.prices ? 'USD' : 'tokens (no --prices: zero prices make cost = total tokens)',
    agentPreset: options.agentPreset ?? null,
    agent: options.agent,
    timeoutMs: options.timeoutMs,
    reportFile: options.report ? resolve(options.report) : null,
    repo: repoInfo,
  }
}

/**
 * One compact dry-run line for the task-set category audit.
 *
 * `missing` is the count of tasks that omitted the field; invalid categories
 * cannot reach here because readTasks() refuses them at load time (an invalid
 * name would otherwise be a silently empty gate bucket), so they only appear as
 * audit problems when a non-CLI caller skipped that validation.
 */
function formatCategoryLine(categories) {
  const counts = TASK_CATEGORIES.map((category) => `${category} ${categories.counts[category] ?? 0}`).join(' · ')
  const targets = TASK_CATEGORIES.map((category) => `${Math.round(CATEGORY_SHARE_TARGETS[category] * 100)}`).join('/')
  let text = `  categories: ${categories.total} task(s) · ${counts} (target ${targets})`
  if (categories.strict) text += ' · strict'
  if (categories.missing) text += ` · missing ${categories.missing}`
  const problems = categories.problems ?? []
  const warnings = categories.warnings ?? []
  if (problems.length > 0) text += `  PROBLEMS: ${problems.join('; ')}`
  if (warnings.length > 0) text += `  warnings: ${warnings.join('; ')}`
  return text
}

function printPlan(plan, options) {
  const lines = []
  lines.push('eval dry run (no agents spawned, no bank requests)')
  lines.push(`  tasks: ${plan.tasks.length} from ${plan.tasksFile}`)
  for (const task of plan.tasks) {
    lines.push(
      `    - ${task.id}  cwd=${task.cwd}  maxAttempts=${task.maxAttempts}` +
        `  ${task.isolated ? `isolate (repo ${task.repo}${task.cwdRel ? `, subdir ${task.cwdRel}` : ''})` : 'no worktree (shared cwd)'}` +
        (task.cwdExists === false ? '  [cwd missing: runs will fail until the fixture exists]' : '') +
        (task.rubric
          ? `  rubric: ${task.rubric.criteria} criteria  passScore=${task.rubric.passScore}`
          : ''),
    )
  }
  if (plan.leakage) {
    const sets = plan.leakage.sets ?? { screening: 0, confirmation: 0 }
    lines.push(
      `  leakage: ${plan.leakage.checked ?? plan.tasks.length} task(s) checked · screening ${sets.screening} · confirmation ${sets.confirmation}` +
        (plan.leakage.ok ? '' : `  PROBLEMS: ${(plan.leakage.problems ?? []).join('; ')}`),
    )
  }
  // Category audit line: distribution against the preregistered targets, with the
  // structural counts a reader needs to tell "forgot the field" from "drifted mix".
  // Keep this one line compact; the full object stays in --json / the report.
  if (plan.categories) {
    lines.push(formatCategoryLine(plan.categories))
  }
  if (plan.pin) {
    const config = plan.pin.config ?? {}
    lines.push(
      `  pin: plugin ${plan.pin.plugin?.version ?? 'unknown'} · tuner config ${config.path ?? 'n/a'}` +
        (config.sha256 ? ` sha256 ${config.sha256.slice(0, 12)}…` : ' (absent)') +
        ` · autoTune ${config.autoTune === null || config.autoTune === undefined ? 'unset (default on)' : String(config.autoTune)}`,
    )
  }
  lines.push(`  arms: ${plan.arms.length} (${plan.armsSource.kind}${plan.armsSource.path ? `: ${plan.armsSource.path}` : ''})`)
  for (const arm of plan.arms) {
    const env = Object.entries(arm.env)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(' ')
    lines.push(
      `    - ${arm.name}${arm.label ? ` (${arm.label})` : ''}${env ? `  env: ${env}` : ''}` +
        (arm.hint ? `  hint: ${arm.hint}` : '') +
        (arm.requires.length > 0 ? `  requires: ${arm.requires.join('; ')}` : ''),
    )
  }
  lines.push(`  repeats: ${plan.repeats} · attempts: ${plan.attemptsDefault} default (per-task overrides shown above)`)
  lines.push(
    plan.assignment
      ? `  runs: ${plan.assignment.assignedRuns} randomized unit(s) from ${plan.assignment.file} ` +
        `(seed ${plan.assignment.seed}; not a paired design) · at most ${plan.maxAgentInvocations} agent invocations`
      : `  runs: ${plan.tasks.length} tasks × ${plan.arms.length} arms × ${plan.repeats} repeats = ` +
        `${plan.plannedRuns} runs · at most ${plan.maxAgentInvocations} agent invocations`,
  )
  lines.push(
    `  memory baseline: ${plan.memoryBaseline ?? 'auto (R0/A0 when an arm is present)'}` +
      (plan.memoryBaseline ? ' (report memory/MIDR compares against this arm)' : ' (pass --memory-baseline to pin the protocol arm)'),
  )
  if (plan.rubric) {
    const rubric = plan.rubric
    let text
    if (rubric.declared === 0) {
      text = rubric.judgeConfigured
        ? 'no task declares a rubric (judge configured, nothing to score)'
        : 'no task declares a rubric'
    } else if (rubric.disabledByFlag) {
      text = `${rubric.declared} task(s) declare a rubric · disabled by --no-rubric (no judge call)`
    } else if (!rubric.enabled) {
      text =
        `${rubric.declared} task(s) declare a rubric · no judge configured ` +
        '(set --rubric-model and --rubric-endpoint or HINDSIGHT_EVAL_RUBRIC_MODEL / ' +
        'HINDSIGHT_EVAL_RUBRIC_ENDPOINT) → advisory rubric scoring would be skipped'
    } else {
      text =
        `${rubric.declared} task(s) declare a rubric · ADVISORY judge ${rubric.model} @ ${rubric.endpoint} ` +
        `(timeout ${rubric.timeoutMs}ms, strict ${rubric.strict ? 'on' : 'off'}, key env ${rubric.apiKeyEnv}) ` +
        '— deterministic checks remain the only gate; --dry-run never contacts the judge'
    }
    lines.push(`  rubric: ${text}`)
  }
  lines.push(
    `  isolation: ${plan.isolation.enabled ? 'on' : 'off'}` +
      (plan.isolation.enabled
        ? ` · worktree root: ${plan.isolation.worktreeRoot ?? '<os.tmpdir()>/dsh-hindsight-eval-worktrees'}`
        : ' (agents run in task.cwd)') +
      (plan.isolation.keepWorktrees ? ' · worktrees kept' : '') +
      (plan.isolation.resetBetweenAttempts ? ' · reset between attempts' : ''),
  )
  lines.push(`  bank: ${plan.bank.bankId} at ${plan.bank.apiUrl} (token: ${plan.bank.tokenSource})`)
  if (plan.bank.verify) {
    lines.push(
      `  fingerprint: verify ${plan.bank.verify} (sha256 ${plan.bank.expectedFingerprint}) before running; abort on drift`,
    )
  }
  if (plan.bank.fingerprintOut) {
    lines.push(`  fingerprint: capture → ${plan.bank.fingerprintOut} before running`)
  }
  if (plan.bank.strict) {
    lines.push(
      '  fingerprint mode: strict content snapshot (every page body hashed; ' +
        (plan.bank.allowPartial ? 'partial capture allowed and labelled' : 'abort if any body is unreadable') + ')',
    )
  }
  if (!plan.bank.verify && !plan.bank.fingerprintOut) {
    lines.push('  fingerprint: none (pass --fingerprint-out or --verify-fingerprint to freeze the bank)')
  }
  lines.push(`  prices: ${plan.prices ?? 'none'} · cost unit: ${plan.costUnit}`)
  lines.push(`  agent: ${plan.agent.join(' ')}${plan.agentPreset ? ` (preset ${plan.agentPreset})` : ''} · timeout ${plan.timeoutMs}ms`)
  if (plan.trace) {
    lines.push(`  trace: ${plan.trace.dir} (env ${plan.trace.env}; attempt sessionId captured from in-process agent stdout)`)
  } else {
    lines.push('  trace: off (pass --trace-dir to persist decision traces for eval/outcomes.mjs)')
  }
  lines.push(`  report: ${plan.reportFile ?? 'none'}${options.dryRun ? ' (not written in --dry-run)' : ''}`)
  return lines.join('\n')
}

function attachErrorCleanup(state, options, error) {
  if (options.keepWorktrees) return
  for (const handle of state.handles) {
    if (handle.disposed) continue
    try {
      disposeWorktree(handle)
    } catch {
      // The primary error is the one worth reporting.
    }
  }
  return error
}

/**
 * Run the CLI. Returns the process exit code.
 * Throws for harness errors (the caller maps that to exit 1).
 */
export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  // Keep this run's tuner journal/state out of the operator's real DSH home
  // unless they asked for it explicitly. Must happen before pinExperimentConfig()
  // reads tunerState() and before createRunner() snapshots process.env for the
  // agent/check subprocesses.
  const dshHome = prepareDshHome()
  if (dshHome.isolated) {
    process.once('exit', dshHome.cleanup)
    process.stderr.write(
      `eval: DSH_HOME is unset; this run journals to ${dshHome.path} (set DSH_HOME to reuse a specific home)\n`,
    )
  }
  // v0.29 trace capture: resolve/create this run's decision-trace directory
  // before any attempt (a dry run only plans the path). A trace problem is a
  // warning, never a harness failure: outcome attribution is observational.
  let resolvedTraceDir = null
  if (options.traceDir) {
    try {
      resolvedTraceDir = resolveTraceDir({ traceDir: options.traceDir, create: !options.dryRun })
    } catch (error) {
      process.stderr.write(
        `eval: warning: trace capture disabled (cannot create the trace directory ${options.traceDir}: ` +
          `${error && error.message ? error.message : error}); the run continues without traces\n`,
      )
    }
  }
  // Carried on `options` so buildPlan can show the same absolute path, and read
  // by createRunner for the per-attempt env.
  options.resolvedTraceDir = resolvedTraceDir
  const traceCapture = resolvedTraceDir ? { errors: 0, sessions: 0 } : null
  const tasks = readTasks(options.tasks)
  // Task taxonomy audit (protocol §taxonomy): the preregistered category mix is
  // what makes the category MIDR gate auditable. Strict is for the confirmation
  // run and fails before any worktree or agent, --dry-run included; lenient runs
  // only warn so a screening set can still be shaped.
  const categories = auditCategoryBalance(tasks, { strict: options.strictTaskSet })
  if (options.strictTaskSet && !categories.ok) {
    throw new Error(`task-set category audit failed (--strict-task-set):\n- ${categories.problems.join('\n- ')}`)
  }
  if (categories.warnings.length > 0) {
    process.stderr.write(`eval: warning: task-set categories: ${categories.warnings.join('; ')}\n`)
  }
  const armsResult = resolveArms(options.arms)
  const armNames = armsResult.arms.map((arm) => arm.name)
  const durableRowSink = options.durableRowContext ? prepareRowSink(options.durableRowContext,{tasks,armNames,options}) : null
  // The protocol baseline is an arm the report compares against, so it must be a
  // matrix member: memoryValue() would otherwise silently fall back or drop the
  // memory block, and a gate would read a baseline nobody ran. Checked here,
  // after arms resolution and before any run (--dry-run included).
  if (options.memoryBaseline !== null && options.memoryBaseline !== undefined && !armNames.includes(options.memoryBaseline)) {
    throw new Error(
      `--memory-baseline references arm ${JSON.stringify(options.memoryBaseline)}, which is not in this run; ` +
        `selected arms: ${armNames.join(', ')}`,
    )
  }
  const gatedArms = armsResult.arms.filter((arm) => Array.isArray(arm.requires) && arm.requires.length > 0)
  if (gatedArms.length > 0) {
    const detail = gatedArms.map((arm) => `${arm.name}: ${arm.requires.join('; ')}`).join('\n')
    if (!options.allowUnmetRequires) {
      throw new Error(
        'selected arm(s) declare setup the harness cannot verify from environment variables ' +
          '(do that setup, then pass --allow-unmet-requires):\n' +
          detail,
      )
    }
    process.stderr.write(`eval: warning: running arm(s) whose declared requires are not verified:\n${detail}\n`)
  }
  const primary = options.primary ? parsePrimary(options.primary, armNames) : null
  // Experimental P2R: an assignment manifest is validated against the task
  // set/arms/repeats *before* any worktree, agent or bank call. It selects one
  // arm per task/repeat, so the run is not a paired design and must not be read
  // as a P1/P2 gate result.
  let assignmentManifest = null
  let assignmentUnits = null
  if (options.assignment) {
    const { target, value } = readJsonFile(options.assignment, 'assignment file')
    const check = validateAssignment(value, { tasks, arms: armsResult.arms, repeats: options.repeats })
    if (!check.ok) {
      throw new Error(`assignment manifest ${target} is invalid:\n- ${check.errors.join('\n- ')}`)
    }
    assignmentManifest = value
    assignmentUnits = assignmentLookup(value)
    if (options.primary) {
      process.stderr.write(
        'eval: warning: --assignment selects one arm per task/repeat; --primary gates assume a paired design and are not valid evidence here\n',
      )
    }
  }
  const repoInfo = detectRepo(tasks)
  if (options.freshBank && options.bank) {
    throw new Error('--fresh-bank cannot be combined with --bank: the generated id must not be overridden')
  }
  if (options.freshBank && options.verifyFingerprint) {
    throw new Error('--fresh-bank cannot be combined with --verify-fingerprint: a fresh bank has no frozen baseline')
  }
  if (options.noRubric && options.rubricStrict) {
    throw new Error('--rubric-strict cannot be combined with --no-rubric: strictness needs rubric scoring to run')
  }
  if (options.strictFingerprint && !options.fingerprintOut && !options.verifyFingerprint) {
    throw new Error(
      '--strict-fingerprint only applies with --fingerprint-out (capture) or a strict --verify-fingerprint file',
    )
  }
  if (options.fingerprintAllowPartial && !options.strictFingerprint) {
    throw new Error('--fingerprint-allow-partial only applies with --strict-fingerprint')
  }
  if (options.freshBank) {
    const { resolved: base } = resolveConfiguredBank(options, repoInfo)
    options.bank = uniqueBankId(base.bank)
  }
  // Leak prevention (roadmap §6): a task that will see memory must declare the
  // history cutoff, and the cutoff must not admit commits after the task began.
  // The audit runs here so --dry-run fails loudly too, instead of the first
  // agent run discovering it.
  const memoryArms = armsResult.arms.filter((arm) => armUsesMemory(arm))
  const leakage = auditTaskLeakage(tasks, { requireAsOf: memoryArms.length > 0 })
  if (!leakage.ok) {
    throw new Error(`task leakage checks failed:\n- ${leakage.problems.join('\n- ')}`)
  }
  // Warnings are not a gate, but they must be visible: an unverified ancestry
  // means the task's starting tree could already contain the fix.
  if (leakage.warnings && leakage.warnings.length > 0) {
    process.stderr.write(`eval: warning: task leakage ancestry could not be proven:\n- ${leakage.warnings.join('\n- ')}\n`)
  }
  // Pin what an experiment must not silently move: the plugin version and the
  // tuner config/state the runs start from. Re-verified after the run.
  const pin = pinExperimentConfig()

  if (options.dryRun) {
    if (options.report) {
      process.stderr.write(
        `eval: warning: --dry-run does not write the report (${resolve(options.report)}); drop --dry-run to write it\n`,
      )
    }
    const plan = buildPlan(
      options,
      tasks,
      armsResult,
      resolveConfiguredBank(options, repoInfo).resolved,
      repoInfo,
      assignmentManifest,
    )
    plan.leakage = leakage
    // Categories are attached next to the leakage audit, exactly as they are in
    // the report, so --json consumers see one stable shape in both modes.
    plan.categories = categories
    plan.pin = {
      plugin: pin.plugin,
      config: { path: pin.file, sha256: pin.configHash, autoTune: pin.autoTune },
    }
    if (options.json) process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    else process.stdout.write(`${printPlan(plan, options)}\n`)
    return 0
  }

  const prices = options.prices ? readPrices(options.prices) : null
  // Rubric scoring is advisory and strictly optional. Resolve the judge now (a
  // dry run returned above, so this path never runs without --dry-run) and say
  // loudly when tasks ask for a rubric but no judge can be reached.
  const rubricTasks = tasks.filter((task) => task.rubric)
  // Build the judge only when there is something to score: a misconfigured
  // judge must not turn an experiment without rubric tasks into a harness error.
  const rubricJudge = rubricTasks.length > 0 ? resolveRubricJudge(options) : null
  const rubricApiKeySet = Boolean(envString(process.env, options.rubricApiKeyEnv))
  if (rubricTasks.length > 0 && !options.noRubric && !rubricJudge) {
    process.stderr.write(
      `eval: warning: ${rubricTasks.length} task(s) declare a rubric but no judge is configured ` +
        '(--rubric-model + --rubric-endpoint, or HINDSIGHT_EVAL_RUBRIC_MODEL / ' +
        'HINDSIGHT_EVAL_RUBRIC_ENDPOINT); advisory rubric scoring is skipped\n',
    )
  }
  const bank = await prepareBank(options, tasks)
  // When a fingerprint was captured or verified, re-check it before every new
  // arm and once at the end: one check before the experiment cannot notice a
  // background consolidation that changes the bank while arms are running.
  const verifyBank = bank.fingerprint
    ? async ({ arm, stage }) => {
        const label = stage === 'end' ? 'before the experiment finished' : `before arm ${arm?.name ?? '?'}`
        try {
          await assertFrozen(bank.fingerprint, {
            apiUrl: bank.info.apiUrl,
            bank: bank.info.bankId,
            token: options.apiToken ?? undefined,
          })
        } catch (error) {
          throw new Error(`bank fingerprint check failed ${label}: ${error.message}`)
        }
      }
    : undefined
  const state = { worktrees: [], handles: [], cleanupErrors: [] }
  const hooks = createWorktreeHooks(options, state)
  const startedAt = new Date().toISOString()

  let evaluation
  try {
    evaluation = await evaluate({
      tasks,
      arms: armsResult.arms,
      runTask: createRunner({ ...options, rubricJudge, traceDir: resolvedTraceDir, traceCapture }),
      repeats: options.repeats,
      primary,
      prices,
      fingerprint: bank.fingerprint,
      defaultMaxAttempts: options.attempts,
      // The protocol baseline (A1 for P1, A3 for P2) is pinned per run so the
      // memory/MIDR blocks compare the same pair across reports. evaluate() hands
      // it to memoryValue(); it was validated against the selected arms above.
      memoryBaseline: options.memoryBaseline,
      prepareRun: hooks.prepareRun,
      finishRun: hooks.finishRun,
      verifyBank,
      shouldRun: assignmentUnits
        ? ({ task, arm, repeat }) => assignmentUnits.get(`${task.id}\u0000${repeat}`) === arm.name
        : undefined,
      requireAsOf: memoryArms.length > 0,
      onRow: options.json && !durableRowSink
        ? undefined
        : (row) => {
            durableRowSink?.(row)
            if(options.json)return
            const outcome = row.passed ? 'pass' : 'fail'
            const signature = row.failureSignature ? ` (${row.failureSignature})` : ''
            // Rubric telemetry is advisory: say what was scored, never change
            // the pass/fail token printed next to it.
            const rubric = row.rubric
              ? row.rubric.scored === true
                ? ` rubric=${Number(row.rubric.score).toFixed(3)}`
                : ' rubric=error'
              : ''
            process.stderr.write(
              `[${row.arm} ${row.taskId} r${row.repeat} a${row.attempt}] ${outcome}${signature}${rubric}\n`,
            )
          },
    })
  } catch (error) {
    throw attachErrorCleanup(state, options, error)
  }
  const finishedAt = new Date().toISOString()
  // The pinned config must still be the config the runs used: autoTune rewriting
  // it mid-experiment would silently change every later arm.
  const pinCheck = verifyPinnedConfig(pin)
  if (!pinCheck.ok) {
    throw attachErrorCleanup(state, options, new Error(`experiment config guard failed: ${pinCheck.problems.join('; ')}`))
  }

  const report = {
    ...evaluation,
    experiment: {
      startedAt,
      finishedAt,
      tasksFile: resolve(options.tasks),
      armsSource: armsResult.source,
      agentPreset: options.agentPreset ?? null,
      agent: options.agent,
      timeoutMs: options.timeoutMs,
      attemptsDefault: options.attempts,
      repeats: options.repeats,
      isolate: options.isolate,
      worktreeRoot: options.worktreeRoot ? resolve(options.worktreeRoot) : null,
      keepWorktrees: options.keepWorktrees,
      resetBetweenAttempts: options.resetBetweenAttempts,
      allowUnmetRequires: options.allowUnmetRequires,
      armRequires: gatedArms.map((arm) => ({ arm: arm.name, requires: arm.requires })),
      armHints: armsResult.arms
        .filter((arm) => typeof arm.hint === 'string' && arm.hint.trim() !== '')
        .map((arm) => ({ arm: arm.name, hint: arm.hint.trim() })),
      seed: options.seed,
      bootstraps: options.bootstraps,
      alpha: 0.05,
      midrThreshold: options.midrThreshold,
      // Recorded for reproducibility: which arm the P39 memory block was paired
      // against (null = the historical R0/A0 fallback), and whether the task-set
      // category audit was allowed to refuse the file.
      memoryBaseline: options.memoryBaseline ?? null,
      strictTaskSet: Boolean(options.strictTaskSet),
      // Rubric scoring configuration is recorded for reproducibility, but the
      // key VALUE never is: only the env var name and whether it was set. The
      // advisory note is part of the report so a reader cannot mistake a rubric
      // score for evidence of correctness.
      rubric: {
        declaredTasks: rubricTasks.map((task) => task.id),
        enabled: Boolean(rubricJudge),
        skippedByFlag: Boolean(options.noRubric),
        judgeConfigured: rubricJudgeConfigured(options),
        strict: Boolean(options.rubricStrict),
        model: rubricJudge ? options.rubricModel ?? null : null,
        modelSource: options.rubricModelSource ?? null,
        endpoint: rubricJudge ? options.rubricEndpoint ?? null : null,
        endpointSource: options.rubricEndpointSource ?? null,
        apiKeyEnv: options.rubricApiKeyEnv,
        apiKeySet: rubricJudge ? rubricApiKeySet : false,
        timeoutMs: options.rubricTimeoutMs,
        agentOutputLimit: DEFAULT_MAX_OUTPUT_CHARS,
        advisory:
          'rubric scores are advisory; deterministic check exit codes, MIDR and completeness remain the only gates',
      },
      prices: options.prices ? resolve(options.prices) : null,
      costUnit: prices ? 'USD' : 'tokens (zero prices: cost = total tokens)',
      platform: process.platform,
      node: process.version,
      cwd: process.cwd(),
      // Evidence pins: what the runs were actually executed with. The resolved
      // bank id already lives in report.bank; repeating it here keeps the
      // experiment block self-describing.
      plugin: pin.plugin,
      bankId: bank.info.bankId,
      tuner: {
        configPath: pin.file,
        configSha256: pin.configHash,
        statePath: pin.stateFile,
        autoTune: pin.autoTune,
        appliedAtStart: pin.applied,
        configUnchanged: !pinCheck.configChanged,
        stateChanged: pinCheck.stateChanged,
      },
    },
    bank: bank.info,
    worktrees: state.worktrees,
    cleanupErrors: state.cleanupErrors,
    // Additive evidence block next to `leakage`: the actual category mix the
    // runs were graded on, with the audit verdict, targets and messages. The
    // per-task `category` is already carried by report.tasks (harness.evaluate
    // spreads the normalized tasks), so a gate can compute per-category MIDR.
    categories,
    // Additive v0.29 capture metadata: null when --trace-dir was not requested.
    // eval/outcomes.mjs discovers report.trace.dir when --traces is omitted.
    // captureErrors counts attempts whose trace could not be correlated because
    // the agent emitted no parsable sessionId (never a run failure).
    trace: traceReportMetadata(resolvedTraceDir, traceCapture ? traceCapture.errors : 0),
    // Experimental P2R: frozen assignment metadata, null in paired runs.
    assignment: assignmentManifest
      ? {
          schema: assignmentManifest.schema,
          seed: assignmentManifest.seed,
          design: assignmentManifest.design,
          assignedRuns: assignmentManifest.assignments.length,
          counterfactual: false,
        }
      : null,
  }
  report.midr = stats.memoryGate(report.memory, { threshold: options.midrThreshold })
  report.generalization = stats.generalizationCheck(tasks, { agent: options.agent })

  let text = formatReport(report, {
    primary,
    seed: options.seed,
    bootstraps: options.bootstraps,
  })
  if (report.midr && !report.midr.passed) {
    const failed = report.midr.arms.filter((arm) => !arm.pass).map((arm) => `${arm.arm} ${(arm.midr * 100).toFixed(1)}%`)
    text += `\nMIDR gate FAILED (ceiling ${(report.midr.threshold * 100).toFixed(1)}%): ${failed.join(', ')}`
  }
  if (report.generalization.warnings.length > 0) {
    text += `\nGeneralization warnings: ${report.generalization.warnings.join('; ')}`
  }
  if (traceCapture && traceCapture.errors > 0) {
    process.stderr.write(
      `eval: warning: ${traceCapture.errors} attempt(s) had no parsable sessionId; ` +
        'their decision traces cannot be joined (report.trace.captureErrors)\n',
    )
  }
  if (options.report) writeReport(report, options.report)
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${text}\n`)

  if (state.cleanupErrors.length > 0) {
    // A worktree that cannot be deleted is a cleanup problem, not a lost
    // experiment: the rows and the report were already written. Windows keeps a
    // directory handle open while a just-exited agent or its shell hooks are
    // still finishing, and that must not turn a completed run into exit 1.
    const first = state.cleanupErrors[0]
    process.stderr.write(
      `eval: warning: ${state.cleanupErrors.length} worktree cleanup error(s); first: ${first.path}: ${first.message}\n` +
        'eval: the report is complete; remove the leftover directories manually or pass --keep-worktrees next time.\n',
    )
  }
  return 0
}

// Re-export a few helpers so eval scripts and the selftest can share them
// without importing the CLI implementation twice.
export { DEFAULT_ARMS, stats, summarizeCompat }

function canonicalPath(value) {
  const absolute = resolve(value)
  try {
    return realpathSync.native(absolute)
  } catch {
    return absolute
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  const self = canonicalPath(fileURLToPath(import.meta.url))
  const script = canonicalPath(process.argv[1])
  return process.platform === 'win32'
    ? self.toLowerCase() === script.toLowerCase()
    : self === script
}

if (invokedDirectly()) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      const message = error && error.message ? error.message : String(error)
      process.stderr.write(`eval: ${message}\n`)
      process.exitCode = 1
    })
}

#!/usr/bin/env node
/**
 * Memory-lane agent wrapper for the evaluation harness.
 *
 * The harness spawns an agent with the task prompt on stdin. This wrapper asks
 * the plugin's own lane for the turn-time memory of the task's repository, runs
 * it through the governor (so the arm's `retrievalPolicy`, `viewPolicy`,
 * `budgetPolicy` and tiers apply exactly as they would in a session), prepends
 * the governed block to the prompt, and then runs the real agent CLI.
 *
 *   --agent-command '["node","<repo>/eval/agents/memory-lane.mjs"]'
 *
 * The agent CLI is `HINDSIGHT_EVAL_AGENT_BIN` (default `claude`) plus
 * `HINDSIGHT_EVAL_AGENT_ARGS` (JSON array, default `["-p","--output-format","json",
 * "--permission-mode","acceptEdits","--strict-mcp-config","--mcp-config",
 * "{\"mcpServers\":{}}"]` so the agent's own MCP servers cannot wedge a run).
 * Stdout/stderr are inherited so the
 * harness sees the agent's JSON usage exactly as without this wrapper.
 *
 * Everything is local: the lane reads the daemon at the configured loopback URL,
 * and the wrapper refuses a non-loopback URL before it reads anything.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { isLoopbackUrl } from '../../lib/local-api.js'
import { normalizeConfig } from '../../index.js'
import { createGovernor } from '../../lib/governor.js'
import { createMemoryLane, resolveRuntimeTarget } from '../../lib/memory-lane.js'
import { estimateCalibratedTokens, estimateTokens } from '../../lib/tokens.js'

/** Read all of stdin as text (the harness writes the prompt then closes it). */
export function readStdin(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    const chunks = []
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('end', () => resolve(chunks.join('')))
    stream.on('error', reject)
  })
}

/** The message the governor would inject for this memory text. */
function memoryMessage(text) {
  return {
    id: 'memory-lane-eval',
    role: 'user',
    source: { kind: 'plugin:hindsight', form: 'recall' },
    content: [{ type: 'text', text }],
  }
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
  }
  return ''
}

/**
 * Build the governed memory block for a prompt.
 *
 * @param {object} options
 * @param {string} options.prompt
 * @param {string} options.cwd
 * @param {object} [options.settings]
 * @returns {Promise<{text: string | null, tokens: number}>}
 */
export async function governedMemory({ prompt, cwd = process.cwd(), settings = null } = {}) {
  const base = settings ?? normalizeConfig({}, process.env)
  const target = resolveRuntimeTarget(cwd)
  if (!isLoopbackUrl(target.server.apiUrl)) {
    throw new Error(`memory-lane wrapper refuses a non-loopback API URL (${target.server.apiUrl})`)
  }
  if (target.server.disabled) return { text: null, tokens: 0 }
  const lane = createMemoryLane({
    ...base,
    readOnly: true,
    autoSeed: false,
    retainSessions: false,
    manageBankConfig: false,
    autoReflect: false,
    allowMemoryRetain: false,
  })
  const recall = await lane.fetchTurnRecall({ cwd, promptText: prompt })
  if (!recall) return { text: null, tokens: 0 }
  const stats = {
    sources: {}, stackTurns: 0, preSteps: 0, prestepErrors: 0, totalChars: 0, totalTokens: 0,
    turns: 0, seen: 0, lastTurnTokens: 0, maxTurnTokens: 0, scenarios: {}, tiers: {}, capped: 0,
    dropped: 0, trimmedTokens: 0, viewTurns: 0, viewKept: 0, viewOmitted: 0, reentered: 0,
    deltas: 0, deltaSaved: 0, repeatSkips: 0, savedTokens: 0, lastRepeat: 0,
  }
  const calibrated = base.tokenBudgetMode === 'calibrated'
  const count = calibrated ? estimateCalibratedTokens : estimateTokens
  const meter = { mode: calibrated ? 'calibrated' : 'fast', measure: count, count, fastCount: count }
  const governor = createGovernor(base, stats, meter, {})
  try {
    // The governor scores the memory against this turn's text. A wrapper that
    // handed it only the memory message made that context empty, so every arm was
    // compiled against nothing; the user prompt has to be in the message list.
    const decision = await governor.onPreStep(
      { agent: { session: { header: { id: `eval-${process.pid}`, cwd } } } },
      async () => ({
        kind: 'enter',
        messages: [
          {
            id: 'eval-user',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: prompt }],
          },
          memoryMessage(recall),
        ],
      }),
    )
    const message = (decision.messages ?? []).find((entry) => entry?.source?.kind === 'plugin:hindsight')
    const text = messageText(message)
    return { text: text || null, tokens: text ? count(text) : 0, raw: recall }
  } finally {
    governor.dispose()
  }
}

function redactConfigSecrets(value) {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(redactConfigSecrets)
  const copy = {}
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = key === 'apiToken' ? '[REDACTED]' : redactConfigSecrets(entry)
  }
  return copy
}

async function main() {
  const prompt = await readStdin()
  const governed = await governedMemory({ prompt, cwd: process.cwd() })
  // Fact-delivery record for the needle set. The task names one needle value in
  // its env; whether the governed block carries it is what a retrieval change
  // must move. This is deliberately independent of task success.
  const factLog = process.env.HINDSIGHT_EVAL_FACT_LOG
  const needle = process.env.HINDSIGHT_EVAL_NEEDLE
  if (factLog && needle) {
    const value = String(needle).includes('=') ? String(needle).split('=').slice(1).join('=') : String(needle)
    const present = Boolean(governed.text && governed.text.includes(value))
    appendFileSync(factLog, `${JSON.stringify({
      task: process.env.HINDSIGHT_EVAL_TASK_ID ?? null,
      needle,
      present,
      tokens: governed.tokens,
    })}\n`)
  }
  const debugDir = process.env.HINDSIGHT_EVAL_DEBUG_DIR
  if (debugDir) {
    try {
      mkdirSync(debugDir, { recursive: true })
      const configPath = process.env.HINDSIGHT_CONFIG ?? null
      const parsedConfig = configPath ? redactConfigSecrets(JSON.parse(readFileSync(configPath, 'utf8'))) : null
      writeFileSync(join(debugDir, `${process.env.__DSH_EVAL_TASK ?? 'task'}-${process.pid}.json`), JSON.stringify({
        configPath,
        config: parsedConfig,
        autoInjectEnv: process.env.HINDSIGHT_AUTO_INJECT ?? null,
        retrievalPolicyEnv: process.env.HINDSIGHT_TUNER_RETRIEVAL_POLICY ?? null,
        governed: governed.text,
        raw: governed.raw ?? null,
      }, null, 2))
    } catch {
      // Debug output must never break a run.
    }
  }
  const banner = governed.text
    ? `## Project memory (injected by the plugin)\n\n${governed.text}\n\n---\n\n`
    : ''
  const bin = process.env.HINDSIGHT_EVAL_AGENT_BIN?.trim() || 'claude'
  // The agent CLI's own MCP servers (codegraph, playwright, ...) start slowly
  // and can wedge a headless run for many minutes; an evaluation agent needs none
  // of them, so the default is an empty MCP config.
  const args = process.env.HINDSIGHT_EVAL_AGENT_ARGS
    ? JSON.parse(process.env.HINDSIGHT_EVAL_AGENT_ARGS)
    : [
        '-p', '--output-format', 'json', '--permission-mode', 'acceptEdits',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      ]
  if (!Array.isArray(args) || args.some((part) => typeof part !== 'string')) {
    process.stderr.write('memory-lane wrapper: HINDSIGHT_EVAL_AGENT_ARGS must be a JSON string array\n')
    process.exit(2)
  }
  // Never hand the evaluation's own bookkeeping to the agent: a task's needle
  // value and id belong to the harness, and an agent that could read them would
  // bypass memory entirely.
  const childEnv = { ...process.env }
  delete childEnv.HINDSIGHT_EVAL_NEEDLE
  delete childEnv.HINDSIGHT_EVAL_TASK_ID
  delete childEnv.HINDSIGHT_EVAL_FACT_LOG
  delete childEnv.HINDSIGHT_EVAL_DEBUG_DIR
  delete childEnv.__DSH_EVAL_TASK
  const child = spawn(bin, args, { stdio: ['pipe', 'inherit', 'inherit'], env: childEnv })
  child.stdin.end(`${banner}${prompt}`)
  child.on('error', (error) => {
    process.stderr.write(`memory-lane wrapper: cannot start ${bin}: ${error.message}\n`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    else process.exit(code ?? 1)
  })
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href : false
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`memory-lane wrapper: ${String(error?.message ?? error)}\n`)
    process.exit(1)
  })
}

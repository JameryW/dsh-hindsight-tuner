#!/usr/bin/env node
/**
 * Zero-CLI, zero-dependency multi-provider eval agent runner.
 *
 * Supports OpenAI, DeepSeek, Ollama (`/v1/chat/completions`) and Anthropic
 * (`/v1/messages`) HTTP APIs while driving `@jameryw/dsh-hindsight-tuner`
 * in-process (standalone `builtin` lane) — requiring neither the external
 * `claude` binary nor `@vectorize-io/hindsight-coding-agents`.
 *
 * Usage with `eval/ab.mjs`:
 *   node eval/ab.mjs --agent-preset deepseek ...
 *   node eval/ab.mjs --agent-command '["node","eval/agents/openai-compatible.mjs","--provider","anthropic"]' ...
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, parseTierEnv } from '../../index.js'
import { hintedPrompt } from './claude-hint.mjs'
import { createTrajectoryCapture, TRAJECTORY_ENV } from '../trajectory.mjs'
import { GATE_ENV, createRevenueGate } from '../trajectory-execution-gate.mjs'

const SUPPORTED_PROVIDERS = new Set(['openai', 'deepseek', 'anthropic', 'ollama'])

const READ_TOOLS = new Set([
  'hindsight_search_pages',
  'hindsight_list_pages',
  'hindsight_read_page',
  'hindsight_recall',
  'hindsight_reflect',
])

const BASE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 file inside the task workspace (max 64 KB).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative path inside the workspace.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write or overwrite a UTF-8 file inside the task workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace.' },
          content: { type: 'string', description: 'Full file content.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact target snippet inside a workspace file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace.' },
          target: { type: 'string', description: 'Exact existing text to replace.' },
          replacement: { type: 'string', description: 'Replacement text.' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories under a relative path (skips .git and node_modules).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative directory (default ".").' } },
      },
    },
  },
]

const SHELL_TOOL = {
  type: 'function',
  function: {
    name: 'run_command',
    description: 'Run a shell command inside the task workspace.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', description: 'Command string to run.' } },
      required: ['command'],
    },
  },
}

const SYSTEM_PROMPT =
  'You are an engineering agent working inside a local repository. Use tools cleanly, verify your edits when shell execution is available, and stay concise.'

/** Fixture verifier plan can pin the exact no-shell, no-memory prompt and schema. */
export function getEvalAgentContract() { return { system: SYSTEM_PROMPT, tools: structuredClone(BASE_TOOLS) } }

function normalizeProviderName(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const lowered = raw.trim().toLowerCase()
  if (!SUPPORTED_PROVIDERS.has(lowered)) {
    throw new Error(`Unsupported LLM provider ${JSON.stringify(raw)}; expected openai, deepseek, anthropic, or ollama`)
  }
  return lowered
}

/** Resolve a normalized endpoint URL, bearer/API key, model, and protocol provider from flags/env. */
export function resolveChatEndpoint(rawBase, env = process.env, options = {}) {
  const explicitProvider = normalizeProviderName(options?.provider || env?.HINDSIGHT_EVAL_LLM_PROVIDER || '')
  const explicitBase = (typeof rawBase === 'string' && rawBase.trim())
    || env?.HINDSIGHT_EVAL_LLM_BASE_URL?.trim()
    || ''

  let provider = explicitProvider
  if (!provider) {
    let hintParsed = null
    const probeUrl = explicitBase || env?.DEEPSEEK_BASE_URL?.trim() || env?.OPENAI_BASE_URL?.trim() || ''
    if (probeUrl) {
      try {
        hintParsed = new URL(probeUrl.replace(/\/+$/, ''))
      } catch {
        hintParsed = null
      }
    }
    if (
      hintParsed?.hostname === 'api.anthropic.com'
      || hintParsed?.pathname?.replace(/\/+$/, '').endsWith('/messages')
      || (!explicitBase && !env?.DEEPSEEK_API_KEY?.trim() && !env?.OPENAI_API_KEY?.trim() && Boolean(env?.ANTHROPIC_API_KEY?.trim()))
    ) {
      provider = 'anthropic'
    } else if (
      hintParsed?.hostname === 'api.deepseek.com'
      || (!explicitBase && Boolean(env?.DEEPSEEK_API_KEY?.trim()) && !env?.OPENAI_API_KEY?.trim())
    ) {
      provider = 'deepseek'
    } else if (hintParsed?.hostname === '127.0.0.1' && hintParsed?.port === '11434') {
      provider = 'ollama'
    } else {
      provider = 'openai'
    }
  }

  let baseCandidate = explicitBase
  if (!baseCandidate) {
    if (provider === 'anthropic') {
      baseCandidate = env?.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com'
    } else if (provider === 'ollama') {
      baseCandidate = env?.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434/v1'
    } else if (provider === 'deepseek') {
      baseCandidate = env?.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com'
    } else {
      baseCandidate = env?.OPENAI_BASE_URL?.trim() || env?.DEEPSEEK_BASE_URL?.trim() || 'https://api.openai.com/v1'
    }
  }

  const parsed = new URL(baseCandidate.replace(/\/+$/, ''))
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (provider === 'anthropic') {
    if (!cleanPath || cleanPath === '') {
      parsed.pathname = '/v1/messages'
    } else if (cleanPath === '/v1') {
      parsed.pathname = '/v1/messages'
    } else if (!cleanPath.endsWith('/messages')) {
      parsed.pathname = `${cleanPath}/messages`
    } else {
      parsed.pathname = cleanPath
    }
    const apiKey = (env?.HINDSIGHT_EVAL_LLM_API_KEY ?? env?.ANTHROPIC_API_KEY ?? '').trim()
    const model = env?.HINDSIGHT_EVAL_LLM_MODEL?.trim() || 'claude-sonnet-4-20250514'
    return { url: parsed.toString(), apiKey, model, provider }
  }

  if (!cleanPath || cleanPath === '') {
    parsed.pathname = '/v1/chat/completions'
  } else if (!cleanPath.endsWith('/chat/completions')) {
    parsed.pathname = `${cleanPath}/chat/completions`
  } else {
    parsed.pathname = cleanPath
  }

  const apiKey = (
    env?.HINDSIGHT_EVAL_LLM_API_KEY
    ?? (provider === 'openai' ? (env?.OPENAI_API_KEY ?? env?.DEEPSEEK_API_KEY) : (env?.DEEPSEEK_API_KEY ?? env?.OPENAI_API_KEY))
    ?? ''
  ).trim()
  const model = env?.HINDSIGHT_EVAL_LLM_MODEL?.trim()
    || (provider === 'deepseek' ? 'deepseek-chat' : provider === 'ollama' ? 'qwen2.5-coder:7b' : 'gpt-4o-mini')
  return { url: parsed.toString(), apiKey, model, provider }
}

function canonical(path) {
  const abs = resolve(path)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function resolveInside(rootDir, userPath) {
  const relArg = typeof userPath === 'string' && userPath.trim() ? userPath.trim() : '.'
  const candidate = resolve(rootDir, relArg)
  let checkTarget = candidate
  try {
    checkTarget = realpathSync(candidate)
  } catch {
    const parent = dirname(candidate)
    try {
      checkTarget = join(realpathSync(parent), candidate.slice(parent.length + 1))
    } catch {
      checkTarget = candidate
    }
  }
  const rel = relative(rootDir, checkTarget)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Refused: path "${userPath}" escapes workspace ${rootDir}`)
  }
  return candidate
}

function shallowList(baseDir, rootDir, depth = 0, out = []) {
  if (out.length >= 200 || depth > 2) return out
  for (const entry of readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const full = join(baseDir, entry.name)
    const rel = relative(rootDir, full).replace(/\\/g, '/')
    if (entry.isDirectory()) {
      out.push(`${rel}/`)
      shallowList(full, rootDir, depth + 1, out)
    } else {
      out.push(rel)
    }
    if (out.length >= 200) break
  }
  return out
}

function textFromMessage(message) {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function isArmMemoryActive(env) {
  const autoInject = String(env.HINDSIGHT_AUTO_INJECT ?? 'pages').trim().toLowerCase()
  if (autoInject === 'none' || autoInject === 'off') return false
  const disabled = String(env.HINDSIGHT_DISABLED ?? '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(disabled)) return false
  if (env.HINDSIGHT_DISABLE_HOOKS) return false
  const lane = String(env.HINDSIGHT_TUNER_MEMORY_LANE ?? '').trim().toLowerCase()
  if (lane === 'off') return false
  return true
}

function parseBoolEnv(val, fallback) {
  if (val === undefined) return fallback
  const lowered = String(val).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(lowered)) return true
  if (['0', 'false', 'no', 'off'].includes(lowered)) return false
  return fallback
}

async function withScopedHindsightEnv(env, fn) {
  if (!env || env === process.env) return fn()
  const saved = new Map()
  for (const [key, value] of Object.entries(env)) {
    // Only HINDSIGHT_* keys are scoped here on purpose. DSH_HOME is *not* one of
    // them: the eval parent (eval/ab.mjs or eval/selftest.mjs) points DSH_HOME at
    // a throwaway home and this child must inherit it as-is, otherwise the plugin
    // applied in-process writes its journal/state into the operator's real
    // ~/.dsh/storages/dsh-hindsight-tuner. See prepareDshHome() in eval/ab.mjs.
    if (!key.startsWith('HINDSIGHT_')) continue
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined)
    if (value === undefined || value === null) delete process.env[key]
    else process.env[key] = String(value)
  }
  try {
    return await fn()
  } finally {
    for (const [key, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  }
}

function buildInProcessHarness(env) {
  const handlers = new Map()
  const tools = new Map()
  const disposers = []
  const ctx = {
    on(event, handler, options = {}) {
      const list = handlers.get(event) ?? []
      const entry = { handler }
      if (options?.prepend) list.unshift(entry)
      else list.push(entry)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event)
        if (!current) return
        const idx = current.indexOf(entry)
        if (idx >= 0) current.splice(idx, 1)
      }
    },
    inject(services, callback) {
      if (Array.isArray(services) && services.includes('tools')) {
        callback({
          tools: {
            register(def) {
              if (def?.name) tools.set(def.name, def)
            },
          },
        })
      }
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }

  const retainAllowed = parseBoolEnv(env.HINDSIGHT_RETAIN_SESSIONS, false)
  const rawMaxTokens = env.HINDSIGHT_TUNER_MAX_INJECT_TOKENS
  const parsedMaxTokens = rawMaxTokens !== undefined ? Number(rawMaxTokens) : undefined
  // An A/B arm pins its own tier table through the environment so the arms do not
  // depend on the shared config file. Only a parsed table is passed through: an
  // invalid value must not silently enable the schema default here either, so
  // apply()/validateSettings() is left to report it (the key stays in the scoped
  // env for the plugin's own env-override path). See parseTierEnv().
  const parsedTiers = parseTierEnv(env.HINDSIGHT_TUNER_BUDGET_TIERS)
  apply(ctx, {
    autoTune: false,
    memoryLane: env.HINDSIGHT_TUNER_MEMORY_LANE ?? 'builtin',
    builtinTools: env.HINDSIGHT_TUNER_BUILTIN_TOOLS ?? 'auto',
    budgetPolicy: env.HINDSIGHT_TUNER_BUDGET_POLICY ?? 'adaptive',
    viewPolicy: env.HINDSIGHT_TUNER_VIEW_POLICY ?? 'truncate',
    repeatPolicy: env.HINDSIGHT_TUNER_REPEAT_POLICY ?? 'skip',
    verifyReminder: parseBoolEnv(env.HINDSIGHT_TUNER_VERIFY_REMINDER, true),
    tokenBudgetMode: env.HINDSIGHT_TUNER_TOKEN_MODE ?? 'calibrated',
    ...(parsedTiers ? { budgetTiers: parsedTiers } : {}),
    ...(Number.isInteger(parsedMaxTokens) && parsedMaxTokens >= 0 ? { maxInjectTokens: parsedMaxTokens } : {}),
    allowMemoryRetain: retainAllowed,
  })

  return { handlers, tools, disposers }
}

async function runPreStepWaterfall(handlers, payload, initialDecision) {
  const list = [...(handlers.get('agent/pre-step') ?? [])]
  let idx = -1
  const dispatch = async (i) => {
    if (i <= idx) throw new Error('middleware next() called multiple times')
    idx = i
    if (i >= list.length) return initialDecision
    return list[i].handler(payload, () => dispatch(i + 1))
  }
  return dispatch(0)
}

function accumulateUsage(totals, raw, provider = 'openai') {
  if (!raw || typeof raw !== 'object') return
  const cacheCreate = Number(raw.cache_creation_input_tokens ?? 0) || 0
  if (provider === 'anthropic') {
    const input = Number(raw.input_tokens ?? 0) || 0
    const output = Number(raw.output_tokens ?? 0) || 0
    const cached = Number(raw.cache_read_input_tokens ?? 0) || 0
    totals.input_tokens += input
    totals.cache_read_input_tokens += cached
    totals.cache_creation_input_tokens += cacheCreate
    totals.output_tokens += output
  } else {
    const prompt = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0) || 0
    const completion = Number(raw.completion_tokens ?? raw.output_tokens ?? 0) || 0
    const cached = Number(
      raw.prompt_tokens_details?.cached_tokens
      ?? raw.prompt_cache_hit_tokens
      ?? raw.cache_read_input_tokens
      ?? 0,
    ) || 0
    totals.input_tokens += Math.max(0, prompt - cached)
    totals.cache_read_input_tokens += cached
    totals.cache_creation_input_tokens += cacheCreate
    totals.output_tokens += completion
  }
  totals.total_tokens = totals.input_tokens + totals.cache_read_input_tokens + totals.cache_creation_input_tokens + totals.output_tokens
}

async function executeAgentTool(toolName, args, { rootDir, allowShell, memoryActive, registeredTools, session }) {
  try {
    if (toolName === 'read_file') {
      const target = resolveInside(rootDir, args.path)
      const st = statSync(target)
      if (st.size > 256 * 1024) return readFileSync(target, 'utf8').slice(0, 65_536)
      return readFileSync(target, 'utf8')
    }
    if (toolName === 'write_file') {
      const target = resolveInside(rootDir, args.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, String(args.content ?? ''), 'utf8')
      return `Wrote ${args.path}`
    }
    if (toolName === 'edit_file') {
      const target = resolveInside(rootDir, args.path)
      const existing = readFileSync(target, 'utf8')
      const search = String(args.target ?? '')
      const replacement = String(args.replacement ?? '')
      if (!search || !existing.includes(search)) {
        return `edit_file failed: target text not found in ${args.path}`
      }
      writeFileSync(target, existing.replace(search, replacement), 'utf8')
      return `Edited ${args.path}`
    }
    if (toolName === 'list_files') {
      const target = resolveInside(rootDir, args.path ?? '.')
      return shallowList(target, rootDir).join('\n') || '(empty)'
    }
    if (toolName === 'run_command') {
      if (!allowShell) return 'Refused: shell execution is disabled (--no-shell).'
      const out = spawnSync(String(args.command ?? ''), {
        cwd: rootDir,
        shell: true,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
      })
      const stdout = String(out.stdout ?? '').slice(-4000)
      const stderr = String(out.stderr ?? '').slice(-2000)
      return `exit=${out.status ?? 1}\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`
    }
    if (READ_TOOLS.has(toolName) && memoryActive && registeredTools.has(toolName)) {
      return await registeredTools.get(toolName).execute(args, { agent: { session } })
    }
    return `Unknown or unavailable tool "${toolName}"`
  } catch (err) {
    return `Tool ${toolName} error: ${err?.message ?? err}`
  }
}

async function requestJson(url, headers, body, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const rawBody = await res.text()
  if (!res.ok) {
    throw new Error(`LLM API ${res.status} from ${url}: ${rawBody.slice(0, 300)}`)
  }
  return JSON.parse(rawBody)
}

/** Execute a multi-step tool loop against an OpenAI/DeepSeek/Ollama or Anthropic API. */
export async function runOpenAiCompatibleAgent({
  prompt,
  cwd = process.cwd(),
  env = process.env,
  apiBase,
  provider,
  model,
  maxSteps,
  allowShell = true,
  timeoutMs = 120_000,
} = {}) {
  return withScopedHindsightEnv(env, async () => {
    const endpoint = resolveChatEndpoint(apiBase, env, { provider })
    const activeModel = (typeof model === 'string' && model.trim()) || endpoint.model
    const stepLimit = Number.isInteger(maxSteps) && maxSteps >= 1
      ? Math.min(40, maxSteps)
      : Math.max(1, Math.min(40, Number(env.HINDSIGHT_EVAL_MAX_STEPS) || 16))
    const rootDir = canonical(cwd)

    const effectivePrompt = hintedPrompt(String(prompt ?? ''), env.HINDSIGHT_EVAL_HINT, {
      prevFailure: env.HINDSIGHT_EVAL_PREV_FAILURE,
      prevSignature: env.HINDSIGHT_EVAL_PREV_SIGNATURE,
    })

    const { handlers, tools: registeredTools, disposers } = buildInProcessHarness(env)
    const memoryActive = isArmMemoryActive(env)
    // A random suffix avoids the same-millisecond collision that two in-process
    // attempts could otherwise produce, which would make their decision traces
    // ambiguous in the offline outcome join. The id stays inside the safe
    // `^eval-[A-Za-z0-9._:-]{1,120}$` pattern used by trace capture.
    const session = {
      header: { id: `eval-${Date.now()}-${randomBytes(3).toString('hex')}`, cwd: rootDir, origin: 'main' },
      events: [],
    }

    let capture = null
    try {
      capture = createTrajectoryCapture({ directory: env[TRAJECTORY_ENV], rootDir, sessionId: session.header.id,
        provider: endpoint.provider, hinted: effectivePrompt !== String(prompt ?? ''),
        recordExecution: endpoint.provider !== 'anthropic' && env.HINDSIGHT_EVAL_TRAJECTORY_EXECUTION === 'true' })
      let userMessages = [{ role: 'user', content: effectivePrompt }]
      if (memoryActive) {
        const decision = await runPreStepWaterfall(
          handlers,
          { agent: { session }, step: 1, signal: { aborted: false } },
          {
            kind: 'enter',
            messages: [{ id: 'eval-user-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: effectivePrompt }] }],
          },
        )
        const extracted = (decision?.messages ?? [])
          .map((m) => textFromMessage(m).trim())
          .filter(Boolean)
        if (extracted.length > 0) {
          userMessages = extracted.map((text) => ({ role: 'user', content: text }))
        }
      }

      const openAiTools = [...BASE_TOOLS]
      if (allowShell) openAiTools.push(SHELL_TOOL)
      if (memoryActive) {
        for (const toolName of READ_TOOLS) {
          const def = registeredTools.get(toolName)
          if (!def) continue
          openAiTools.push({
            type: 'function',
            function: {
              name: def.name,
              description: def.description,
              parameters: def.parameters,
            },
          })
        }
      }

      const usage = {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
      }
      const toolCtx = { rootDir, allowShell, memoryActive, registeredTools, session }
      const revenueGate = env[GATE_ENV] ? createRevenueGate({
        config: JSON.parse(env[GATE_ENV]), rootDir, captureDir: env[TRAJECTORY_ENV],
        sessionId:session.header.id, prompt:effectivePrompt, provider:endpoint.provider,
        allowShell, memoryActive, recordExecution:env.HINDSIGHT_EVAL_TRAJECTORY_EXECUTION==='true',
      }) : null

      let finalText = ''
      let steps = 0
      let endReason = 'step-limit'

      if (endpoint.provider === 'anthropic') {
        const headers = {
          'content-type': 'application/json',
          accept: 'application/json',
          'anthropic-version': '2023-06-01',
        }
        if (endpoint.apiKey) headers['x-api-key'] = endpoint.apiKey
        const anthropicTools = openAiTools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          input_schema: t.function.parameters,
        }))
        const messages = [{
          role: 'user',
          content: userMessages.map((m) => ({ type: 'text', text: m.content })),
        }]

        for (let step = 0; step < stepLimit; step += 1) {
          steps = step + 1
          const request = {
            model: activeModel,
            max_tokens: 4096,
            temperature: 0,
            system: SYSTEM_PROMPT,
            messages,
            tools: anthropicTools,
          }
          const data = await requestJson(endpoint.url, headers, request, timeoutMs)
          accumulateUsage(usage, data.usage, 'anthropic')

          const blocks = Array.isArray(data?.content) ? data.content : null
          if (!blocks) {
            throw new Error(`LLM API returned no content blocks from ${endpoint.url}`)
          }
          finalText = blocks
            .filter((b) => b?.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
          const toolUses = blocks.filter((b) => b?.type === 'tool_use')
          capture?.decision(request, { role: 'assistant', content: blocks
            .filter(b => b?.type === 'text' || b?.type === 'tool_use')
            .map(b => b.type === 'text' ? { type:'text', text:b.text } : { type:'tool_use', id:b.id, name:b.name, input:b.input }) })
          if (toolUses.length === 0) { endReason = 'final'; break }

          messages.push({ role: 'assistant', content: blocks })
          const results = []
          for (const use of toolUses) {
            const args = use?.input && typeof use.input === 'object' ? use.input : {}
            const toolOut = await executeAgentTool(String(use?.name ?? ''), args, toolCtx)
            results.push({ type: 'tool_result', tool_use_id: use.id, content: String(toolOut) })
          }
          messages.push({ role: 'user', content: results })
        }

        capture?.finish(endReason)
        // The eval harness captures this id beside the attempt row so the run's
        // decision traces (written under HINDSIGHT_TUNER_TRACE_DIR) can be joined
        // back to it offline. Unknown to non-eval consumers.
        return { result: finalText, model: activeModel, provider: endpoint.provider, steps, usage, sessionId: session.header.id }
      }

      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...userMessages,
      ]
      const headers = { 'content-type': 'application/json', accept: 'application/json' }
      if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`

      for (let step = 0; step < stepLimit; step += 1) {
        steps = step + 1
        const request = {
          model: activeModel,
          temperature: 0,
          messages,
          tools: openAiTools,
        }
        const data = await requestJson(endpoint.url, headers, request, timeoutMs)
        accumulateUsage(usage, data.usage, endpoint.provider)

        const choiceMsg = data?.choices?.[0]?.message
        if (!choiceMsg || typeof choiceMsg !== 'object') {
          throw new Error(`LLM API returned no choices[0].message from ${endpoint.url}`)
        }
        finalText = typeof choiceMsg.content === 'string' ? choiceMsg.content : ''
        const toolCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : []
        const rawAction={role:'assistant',content:choiceMsg.content??null,tool_calls:toolCalls}
        capture?.decision(request, rawAction)
        if(revenueGate){
          const turn=await revenueGate.turn({step:step+1,action:rawAction,executeRead:(name,args)=>executeAgentTool(name,args,toolCtx)})
          if(toolCalls.length)messages.push(rawAction)
          for(const result of turn.results){
            const index=toolCalls.findIndex(c=>c.id===result.tool_call_id)
            // Multi/ambiguous calls are rejected before execution; do not invent
            // an execution receipt for an ambiguous or malformed call.
            if(index>=0&&toolCalls.filter(c=>c.id===result.tool_call_id).length===1)capture?.execution(index,result)
            messages.push(result)
          }
          if(turn.terminal){endReason=turn.terminal;break}
          continue
        }
        if (toolCalls.length === 0) { endReason = 'final'; break }

        messages.push({
          role: 'assistant',
          content: choiceMsg.content ?? null,
          tool_calls: toolCalls,
        })

        for (const [callIndex,call] of toolCalls.entries()) {
          const toolName = call?.function?.name ?? ''
          let args = {}
          try {
            args = call?.function?.arguments ? JSON.parse(call.function.arguments) : {}
          } catch (err) {
            messages.push({ role: 'tool', tool_call_id: call.id, content: `Invalid tool arguments JSON: ${err.message}` })
            continue
          }
          const toolOut = await executeAgentTool(toolName, args, toolCtx)
          const result = { role: 'tool', tool_call_id: call.id, content: String(toolOut) }
          capture?.execution(callIndex,result)
          messages.push(result)
        }
      }

      revenueGate?.finish(endReason)
      capture?.finish(endReason)
      // The eval harness captures this id beside the attempt row so the run's
        // decision traces (written under HINDSIGHT_TUNER_TRACE_DIR) can be joined
        // back to it offline. Unknown to non-eval consumers.
        return { result: finalText, model: activeModel, provider: endpoint.provider, steps, usage, sessionId: session.header.id }
    } finally {
      try { capture?.close() } catch { /* preserve original outcome */ }
      for (const dispose of disposers) {
        try { dispose() } catch { /* ignore */ }
      }
    }
  })
}

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--no-shell') opts.allowShell = false
    else if (arg === '--provider' && i + 1 < argv.length) opts.provider = argv[++i]
    else if (arg === '--api-base' && i + 1 < argv.length) opts.apiBase = argv[++i]
    else if (arg === '--model' && i + 1 < argv.length) opts.model = argv[++i]
    else if (arg === '--max-steps' && i + 1 < argv.length) opts.maxSteps = Number(argv[++i])
  }
  return opts
}

function readStdin() {
  return new Promise((resolveStdin, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolveStdin(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  return canonical(fileURLToPath(import.meta.url)) === canonical(process.argv[1])
}

if (invokedDirectly()) {
  ;(async () => {
    const cli = parseCliArgs(process.argv.slice(2))
    const timeoutMs = process.env.HINDSIGHT_EVAL_LLM_REQUEST_TIMEOUT_MS === undefined
      ? 120_000 : Number(process.env.HINDSIGHT_EVAL_LLM_REQUEST_TIMEOUT_MS)
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw new Error('invalid eval LLM request timeout')
    const prompt = await readStdin()
    const allowShell = cli.allowShell !== false && parseBoolEnv(process.env.HINDSIGHT_EVAL_ALLOW_SHELL, true)
    const out = await runOpenAiCompatibleAgent({
      prompt,
      cwd: process.cwd(),
      env: process.env,
      apiBase: cli.apiBase,
      provider: cli.provider,
      model: cli.model,
      maxSteps: cli.maxSteps,
      timeoutMs,
      allowShell,
    })
    process.stdout.write(`${JSON.stringify(out)}\n`)
  })().catch((error) => {
    console.error(`openai-compatible: ${error?.message ?? error}`)
    process.exit(1)
  })
}

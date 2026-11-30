#!/usr/bin/env node
/**
 * Deterministic offline eval agent (rehearsal only).
 *
 * WHY: the P1/P2 harness normally needs a real model or the in-process
 * openai-compatible preset plus an LLM endpoint. That makes it impossible to
 * prove the harness plumbing (worktree/cwd, prompt delivery, deterministic
 * check, token capture, report rows) without spending model budget. This agent
 * is a real subprocess with known behaviour: it writes one file and prints one
 * JSON result shaped like the Claude CLI. It never calls a network, never reads
 * the prompt and never runs a shell.
 *
 * Safety: refuses to run unless EVAL_MOCK_AGENT=1, so it cannot be selected
 * accidentally in a real experiment. `EVAL_MOCK_FILE` names the file written
 * relative to the current working directory (default `done.txt`); the rehearsal
 * tasks check for exactly that file.
 *
 * Zero-dependency ESM.
 */
import { appendFileSync } from 'node:fs'

if (process.env.EVAL_MOCK_AGENT !== '1') {
  process.stderr.write('mock eval agent is rehearsal-only: set EVAL_MOCK_AGENT=1\n')
  process.exit(2)
}

const target = typeof process.env.EVAL_MOCK_FILE === 'string' && process.env.EVAL_MOCK_FILE.trim()
  ? process.env.EVAL_MOCK_FILE.trim()
  : 'done.txt'
const content = typeof process.env.EVAL_MOCK_CONTENT === 'string'
  ? process.env.EVAL_MOCK_CONTENT
  : 'rehearsal-ok\n'

try {
  appendFileSync(target, content)
} catch (error) {
  process.stderr.write(`mock eval agent could not write ${target}: ${String(error?.message ?? error)}\n`)
  process.exit(3)
}

process.stdout.write(JSON.stringify({
  type: 'result',
  result: 'rehearsal-ok',
  usage: { input_tokens: 12, output_tokens: 3 },
}))

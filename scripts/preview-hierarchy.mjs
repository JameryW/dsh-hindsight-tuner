#!/usr/bin/env node
/**
 * Read-only preview of the hierarchy view for one question.
 *
 *   node scripts/preview-hierarchy.mjs --query "为什么保留 recall 而不是 pages"
 *   node scripts/preview-hierarchy.mjs --query "..." --budget 800
 *   node scripts/preview-hierarchy.mjs --query "..." --json
 *
 * The work lives in `lib/retrieval/preview.js`, shared with `/hindsight preview`;
 * this file is argument parsing, the local-only guard and the terminal output.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dshHome } from '../lib/config-file.js'
import { isLoopbackUrl } from '../lib/local-api.js'
import { normalizeConfig } from '../index.js'
import { buildPreview, formatPreview, PREVIEW_VERSION, resolveBudget } from '../lib/retrieval/preview.js'
import { resolveRuntimeTarget } from '../lib/memory-lane.js'
import { parseYamlSubset } from './check-config-docs.mjs'

export { formatPreview, PREVIEW_VERSION, resolveBudget }

const USAGE = `Usage: node scripts/preview-hierarchy.mjs --query <text> [options]

  --query <text>     the user question to plan and compile for (required)
  --budget <tokens>  inject ceiling for the view (default: the deep tier under the
                     adaptive policy, otherwise maxInjectTokens)
  --cwd <dir>        resolves the project and its bank (default: cwd)
  --profile-config <file>  cordis.patch.yml to read the hindsight-tuner row from
                     (default: $DSH_PROFILE_DIR / profile under $DSH_HOME)
  --json             print one JSON object instead of the rendered tree
  -h, --help         show this help

Read-only: no profile writes, no journal rows, no defaults changed. The bank is
read exactly like the opt-in hierarchy retrieval policy reads it.`

const VALUE_FLAGS = new Set(['--query', '--budget', '--cwd', '--profile-config'])

/**
 * @param {string[]} argv
 * @returns {{query: string, budget: number | null, cwd: string | null, profileConfig: string | null, json: boolean, help: boolean}}
 */
export function parseArgs(argv = []) {
  const args = { query: '', budget: null, cwd: null, profileConfig: null, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index])
    const equals = raw.indexOf('=')
    const name = equals > 0 ? raw.slice(0, equals) : raw
    if (name === '--json') {
      args.json = true
      continue
    }
    if (name === '--help' || name === '-h') {
      args.help = true
      continue
    }
    if (!VALUE_FLAGS.has(name)) throw new Error(`unknown argument: ${name}`)
    const value = equals > 0 ? raw.slice(equals + 1) : argv[++index]
    if (value === undefined || String(value).trim() === '') throw new Error(`${name} requires a value`)
    if (name === '--query') args.query = String(value)
    else if (name === '--budget') {
      const budget = Number(value)
      if (!Number.isFinite(budget) || budget <= 0) throw new Error('--budget must be a positive number')
      args.budget = Math.trunc(budget)
    } else if (name === '--cwd') args.cwd = String(value)
    else args.profileConfig = String(value)
  }
  return args
}

/** Default profile config path: explicit DSH_PROFILE_DIR, else $DSH_HOME/profiles/<profile>. */
export function resolvePreviewProfilePath(env = process.env) {
  const explicitDir = typeof env.DSH_PROFILE_DIR === 'string' ? env.DSH_PROFILE_DIR.trim() : ''
  if (explicitDir) return join(explicitDir, 'cordis.patch.yml')
  const profile = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim()
    ? env.DSH_PROFILE.trim()
    : 'desktop'
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : dshHome()
  return join(home, 'profiles', profile, 'cordis.patch.yml')
}

/**
 * Extract the `hindsight-tuner` row's config map from a profile patch file.
 *
 * Only the row's top-level YAML block is parsed, so unrelated rows using
 * constructs outside the subset parser cannot make the preview fail.
 */
export function parseProfileTunerConfigText(text, id = 'hindsight-tuner') {
  const lines = String(text ?? '').split(/\r?\n/)
  const escaped = String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const idLine = new RegExp(`^-\\s+id:\\s*(['"]?)${escaped}\\1\\s*(?:#.*)?$`)
  const start = lines.findIndex((line) => idLine.test(line))
  if (start === -1) return null
  let end = start + 1
  for (; end < lines.length; end += 1) {
    const line = lines[end]
    if (line.trim() === '' || /^\s/.test(line) || /^\s*#/.test(line)) continue
    break
  }
  try {
    const parsed = parseYamlSubset(lines.slice(start, end).join('\n'))
    const row = Array.isArray(parsed) ? parsed[0] : parsed
    if (!row || row.id !== id || !row.config || typeof row.config !== 'object' || Array.isArray(row.config)) return null
    return { ...row.config }
  } catch {
    return null
  }
}

export function loadPreviewProfileConfig(path) {
  if (!path || !existsSync(path)) return null
  try {
    return parseProfileTunerConfigText(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Settings for a preview: the active plugin row when available, env overrides, hierarchy forced. */
export function previewSettings({ profileConfig = null, env = process.env } = {}) {
  return normalizeConfig(profileConfig ?? {}, {
    ...env,
    HINDSIGHT_TUNER_RETRIEVAL_POLICY: 'hierarchy',
  })
}

async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`preview: ${error.message}\n`)
    process.stderr.write('preview: run node scripts/preview-hierarchy.mjs --help\n')
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!args.query.trim()) {
    process.stderr.write('preview: --query is required\n')
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const cwd = args.cwd ?? process.cwd()
  const explicitProfilePath = args.profileConfig ? resolve(args.profileConfig) : null
  if (explicitProfilePath && !existsSync(explicitProfilePath)) {
    process.stderr.write(`preview: profile config not found: ${explicitProfilePath}\n`)
    return 2
  }
  const profilePath = explicitProfilePath ?? resolvePreviewProfilePath(process.env)
  const profileConfig = loadPreviewProfileConfig(profilePath)
  const target = resolveRuntimeTarget(cwd)
  if (!isLoopbackUrl(target.server.apiUrl)) {
    process.stderr.write(`preview: refusing a non-loopback API URL (${target.server.apiUrl})\n`)
    return 2
  }
  if (target.server.disabled) {
    process.stderr.write('preview: Hindsight is disabled for this directory\n')
    return 2
  }
  const settings = previewSettings({ profileConfig, env: process.env })
  const preview = await buildPreview({ query: args.query, cwd, budget: args.budget, settings })
  preview.settingsSource = profileConfig ? profilePath : 'defaults'
  process.stdout.write(args.json ? `${JSON.stringify(preview, null, 2)}\n` : `${formatPreview(preview)}\n`)
  return 0
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href : false
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  process.exitCode = await main()
}

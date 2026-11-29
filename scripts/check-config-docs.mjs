/**
 * Configuration/documentation drift guard.
 *
 * The README Configuration table is the page a user trusts before pointing a
 * profile at this bundle. It is also the third copy of the same facts: the
 * shipped row lives in `cordis.patch.yml`, the fallbacks live in
 * `index.js#normalizeConfig`, and the accepted shared-config keys live in
 * `lib/validate.js#CONFIG_RULES`. Hand-maintained copies drift — the README
 * claimed `maxInjectTokens` 3000 for the shipped row while the bundle ships
 * 2400, `prewarmDaemon` false while it ships true, and documented no cap for the
 * global preference bank at all. A release could then change behaviour without
 * the docs following, and the drift is invisible because nothing compiles a
 * README.
 *
 * This script makes the README table generated data:
 *
 *   node scripts/check-config-docs.mjs            # verify (exit 1 on drift)
 *   node scripts/check-config-docs.mjs --write    # regenerate the README block
 *   node scripts/check-config-docs.mjs --root DIR # check another checkout
 *   node scripts/check-config-docs.mjs --json     # machine-readable result
 *
 * The table is rendered from three live sources — the row descriptors in
 * `scripts/config-reference.mjs`, `normalizeConfig({}, {})` and the config map
 * parsed out of `cordis.patch.yml` — so it cannot hold a value that the code
 * does not. The YAML parser below is a deliberately tiny subset: this one file
 * uses comments, `- insert:`/`- id:` sequences, nested maps, quoted strings,
 * numbers and booleans. Anchors, flow collections and block scalars are not
 * part of the subset and fail loudly instead of being half-parsed.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { normalizeConfig } from '../index.js'
import { CONFIG_RULES } from '../lib/validate.js'
import { CONFIG_GROUP_ORDER, CONFIG_REFERENCE } from './config-reference.mjs'

/** Markers that bracket the generated block in README.md. */
export const README_START_MARKER = '<!-- config-table:start -->'
export const README_END_MARKER = '<!-- config-table:end -->'

/** Rendered for a value that does not exist (no schema default / not shipped). */
export const ABSENT = '—'

const TABLE_HEADER = '| Field | Default | Shipped row | Meaning |'
const TABLE_SEPARATOR = '| --- | --- | --- | --- |'

const USAGE = `usage: node scripts/check-config-docs.mjs [--write] [--root <dir>] [--json]

  (no flags)     verify README's generated Configuration table
  --write        rewrite only the block between the config-table markers
  --root <dir>   check another checkout (default: this repository)
  --json         print { ok, problems, table } as JSON
`

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// YAML subset parser (only what cordis.patch.yml uses)
// ---------------------------------------------------------------------------

/** Cut a `#` comment that is outside quotes. `'#'` inside a value is kept. */
function stripYamlComment(line) {
  let quote = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote) {
      if (quote === '"' && char === '\\') { index += 1; continue }
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') { quote = char; continue }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index)
  }
  return line
}

/**
 * Turn the text into a flat token stream. A sequence line `- key: value` becomes
 * a sequence marker plus a normal mapping line at indent+2, which lets one
 * indentation-based parser handle `- insert:` and `- id:` without a second
 * grammar. Comments and blank lines disappear here so the parser never sees them.
 */
function tokenizeYaml(text) {
  const tokens = []
  const lines = String(text).split(/\r?\n/)
  for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
    const stripped = stripYamlComment(lines[lineNumber])
    if (stripped.trim() === '') continue
    const indent = stripped.length - stripped.trimStart().length
    const content = stripped.trim()
    if (content === '---' || content === '...') continue
    if (/^\s*\t/.test(stripped)) throw new Error(`tabs are not supported (line ${lineNumber + 1})`)
    if (content === '-' || content.startsWith('- ')) {
      tokens.push({ seq: true, indent, line: lineNumber + 1 })
      const inline = content === '-' ? '' : content.slice(2).trim()
      if (inline !== '') tokens.push({ seq: false, indent: indent + 2, text: inline, line: lineNumber + 1 })
      continue
    }
    tokens.push({ seq: false, indent, text: content, line: lineNumber + 1 })
  }
  return tokens
}

/** Find the `:` that separates a mapping key from its value (quote-aware). */
function keySeparator(text) {
  let quote = null
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (quote === '"' && char === '\\') { index += 1; continue }
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') { quote = char; continue }
    if (char === ':' && (index + 1 === text.length || /\s/.test(text[index + 1]))) return index
  }
  return -1
}

function unquote(text) {
  const value = text.trim()
  if (value.length < 2) return value
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'")
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1).replace(/\\(["\\])/g, '$1')
    }
  }
  return value
}

/** Scalars used by the bundle row; flow collections are outside the subset. */
function parseYamlScalar(raw) {
  const text = raw.trim()
  if (text.startsWith('{') || text.startsWith('[')) {
    throw new Error(`flow collections are not supported by the config-file parser: ${text}`)
  }
  if (text.startsWith("'") || text.startsWith('"')) {
    if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'")
    if (text.startsWith('"') && text.endsWith('"')) {
      try {
        return JSON.parse(text)
      } catch {
        return text.slice(1, -1)
      }
    }
    throw new Error(`unterminated quoted value: ${text}`)
  }
  if (/^(?:true|True|TRUE)$/.test(text)) return true
  if (/^(?:false|False|FALSE)$/.test(text)) return false
  if (/^(?:null|Null|NULL|~)$/.test(text)) return null
  if (/^[+-]?\d+$/.test(text)) return Number(text)
  if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return Number(text)
  return text
}

function parseYamlSequence(tokens, index, indent) {
  const list = []
  let cursor = index
  while (cursor < tokens.length && tokens[cursor].seq && tokens[cursor].indent === indent) {
    cursor += 1
    if (cursor < tokens.length && !tokens[cursor].seq && tokens[cursor].indent > indent) {
      const parsed = parseYamlNode(tokens, cursor)
      list.push(parsed.value)
      cursor = parsed.next
      continue
    }
    if (cursor < tokens.length && tokens[cursor].seq && tokens[cursor].indent > indent) {
      throw new Error(`nested inline sequences are not supported (line ${tokens[cursor].line})`)
    }
    list.push(null)
  }
  return { value: list, next: cursor }
}

function parseYamlMapping(tokens, index, indent) {
  const map = {}
  let cursor = index
  while (cursor < tokens.length && !tokens[cursor].seq && tokens[cursor].indent === indent) {
    const token = tokens[cursor]
    const separator = keySeparator(token.text)
    if (separator === -1) throw new Error(`unsupported YAML line ${token.line}: ${token.text}`)
    const key = unquote(token.text.slice(0, separator))
    if (key === '') throw new Error(`empty YAML key (line ${token.line})`)
    const rest = token.text.slice(separator + 1).trim()
    cursor += 1
    if (rest !== '') {
      map[key] = parseYamlScalar(rest)
      continue
    }
    if (cursor < tokens.length && tokens[cursor].indent > indent) {
      const parsed = parseYamlNode(tokens, cursor)
      map[key] = parsed.value
      cursor = parsed.next
      continue
    }
    map[key] = null
  }
  return { value: map, next: cursor }
}

function parseYamlNode(tokens, index) {
  if (tokens[index].seq) return parseYamlSequence(tokens, index, tokens[index].indent)
  return parseYamlMapping(tokens, index, tokens[index].indent)
}

/**
 * Parse the indentation-based subset used by `cordis.patch.yml`.
 * Returns the document value (object or array) or null for an empty document.
 * Throws on anchors, flow collections and block scalars rather than guessing:
 * a silently half-parsed config would make the docs guard unsound.
 */
export function parseYamlSubset(text) {
  const tokens = tokenizeYaml(text)
  if (tokens.length === 0) return null
  const parsed = parseYamlNode(tokens, 0)
  if (parsed.next !== tokens.length) {
    throw new Error(`unsupported YAML indentation near line ${tokens[parsed.next]?.line ?? '?'}`)
  }
  return parsed.value
}

/**
 * Extract the config map of the shipped `hindsight-tuner` row from
 * `cordis.patch.yml`. The row is identified by id when present; otherwise the
 * first patch item that carries a `config:` map wins. A file without a config
 * block returns `{}` (the checker then reports nothing shipped, which is
 * accurate) instead of throwing.
 */
export function parseCordisPatchConfig(text) {
  const document = parseYamlSubset(text)
  const patches = Array.isArray(document) ? document : [document]
  let fallback = null
  for (const patch of patches) {
    const items = Array.isArray(patch?.insert) ? patch.insert : []
    for (const item of items) {
      const config = item?.config
      if (!config || typeof config !== 'object' || Array.isArray(config)) continue
      if (item.id === 'hindsight-tuner') return { ...config }
      if (fallback === null) fallback = { ...config }
    }
  }
  return fallback ?? {}
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Scalar inside `{ a: 1 }`; strings keep quotes so the rendered object is unambiguous. */
function formatScalar(value) {
  if (value === undefined || value === null) return 'null'
  if (typeof value === 'string') return `'${value}'`
  if (Array.isArray(value)) return formatValue(value)
  if (isPlainObject(value)) return formatValue(value)
  return String(value)
}

/**
 * Render one cell value. Objects render as `{ light: 800, normal: 1400, deep: 2400 }`
 * (deterministic insertion order) and everything is code-formatted so a reader
 * can tell `false` from false.
 */
export function formatValue(value) {
  if (value === undefined || value === null) return ABSENT
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return `\`${String(value)}\``
  }
  if (Array.isArray(value)) return `\`[${value.map((item) => formatScalar(item)).join(', ')}]\``
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) return '`{}`'
    return `\`{ ${entries.map(([key, item]) => `${key}: ${formatScalar(item)}`).join(', ')} }\``
  }
  return `\`${String(value)}\``
}

function escapeCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function groupRank(group) {
  const rank = CONFIG_GROUP_ORDER.indexOf(group)
  return rank === -1 ? CONFIG_GROUP_ORDER.length : rank
}

/**
 * Render the Configuration table.
 *
 * `rows` are descriptors from `CONFIG_REFERENCE`; `defaults` is the object
 * returned by `normalizeConfig({}, {})`; `shipped` is the config map parsed from
 * `cordis.patch.yml`. Nothing here reads files, so it is pure and testable.
 * Rows are ordered by group, then by declaration order — deterministic output is
 * what lets the checker compare the README block byte for byte.
 */
export function renderConfigTable({ rows = CONFIG_REFERENCE, defaults = {}, shipped = {} } = {}) {
  if (!Array.isArray(rows)) throw new TypeError('renderConfigTable: rows must be an array')
  if (!isPlainObject(defaults)) throw new TypeError('renderConfigTable: defaults must be an object')
  if (!isPlainObject(shipped)) throw new TypeError('renderConfigTable: shipped must be an object')
  const ordered = rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => groupRank(left.row.group) - groupRank(right.row.group) || left.index - right.index)
    .map((entry) => entry.row)
  const lines = [TABLE_HEADER, TABLE_SEPARATOR]
  for (const row of ordered) {
    if (!row || typeof row.field !== 'string' || row.field.trim() === '') {
      throw new TypeError(`renderConfigTable: each row needs a string field (got ${JSON.stringify(row)})`)
    }
    if (typeof row.meaning !== 'string' || row.meaning.trim() === '') {
      throw new TypeError(`renderConfigTable: row \`${row.field}\` needs a meaning`)
    }
    const derived = row.defaultFrom !== 'none' && Object.hasOwn(defaults, row.field) ? defaults[row.field] : undefined
    const shippedValue = Object.hasOwn(shipped, row.field) ? shipped[row.field] : undefined
    const meaning = row.doc ? `${row.meaning} (${row.doc})` : row.meaning
    lines.push(`| \`${row.field}\` | ${formatValue(derived)} | ${formatValue(shippedValue)} | ${escapeCell(meaning)} |`)
  }
  return lines.join('\n')
}

function tableRowCount(table) {
  return table.split('\n').length - 2
}

// ---------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------

function valueKind(value) {
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  return typeof value
}

function splitTableRow(line) {
  const text = line.trim()
  if (!text.startsWith('|')) return []
  const cells = []
  let current = ''
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\' && text[index + 1] === '|') { current += '|'; index += 1; continue }
    if (char === '|') { cells.push(current.trim()); current = ''; continue }
    current += char
  }
  return cells
}

function stripTicks(cell) {
  const text = String(cell ?? '').trim()
  if (text.startsWith('`') && text.endsWith('`') && text.length >= 2) return text.slice(1, -1)
  return text
}

/** Extract the text between the README markers, or null when either is missing. */
function extractReadmeBlock(readme) {
  const start = readme.indexOf(README_START_MARKER)
  if (start === -1) return null
  const end = readme.indexOf(README_END_MARKER, start + README_START_MARKER.length)
  if (end === -1) return null
  return readme.slice(start + README_START_MARKER.length, end)
}

/**
 * Compare the README block against the generated table row by row, so a drift
 * report names the field instead of dumping two tables. The whole-block equality
 * check at the end catches formatting/whitespace drift that no row owns.
 */
function compareTableBlock(block, rendered) {
  const problems = []
  const readmeLines = block.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const renderedLines = rendered.split('\n').map((line) => line.trim())
  const labels = ['Default', 'Shipped row', 'Meaning']

  if (readmeLines[0] !== renderedLines[0]) {
    problems.push(`README configuration table header is stale: expected \`${renderedLines[0]}\``)
  }
  if (readmeLines[1] !== renderedLines[1]) {
    problems.push('README configuration table separator row is stale (run --write)')
  }

  const readmeRows = new Map()
  for (const line of readmeLines.slice(2)) {
    if (!line.startsWith('|')) {
      problems.push(`README config-table block contains a line that is not a table row: ${line.slice(0, 80)}`)
      continue
    }
    const cells = splitTableRow(line)
    const field = stripTicks(cells[0])
    if (field === '') continue
    readmeRows.set(field, cells)
  }

  const renderedFields = new Set()
  for (const line of renderedLines.slice(2)) {
    const cells = splitTableRow(line)
    const field = stripTicks(cells[0])
    if (field === '') continue
    renderedFields.add(field)
    const actual = readmeRows.get(field)
    if (!actual) {
      problems.push(`README configuration table is missing the row for \`${field}\` (run --write)`)
      continue
    }
    for (let cell = 1; cell <= 3; cell += 1) {
      const expected = cells[cell] ?? ''
      const present = actual[cell] ?? ''
      if (present === expected) continue
      if (cell === 3) {
        problems.push(`README table row for \`${field}\` has a stale Meaning cell (run --write)`)
        continue
      }
      problems.push(`README table row for \`${field}\` is stale: ${labels[cell - 1]} is ${present || 'missing'} but the generated table has ${expected || 'missing'}`)
    }
  }
  for (const field of readmeRows.keys()) {
    if (!renderedFields.has(field)) {
      problems.push(`README configuration table documents \`${field}\`, which has no row in CONFIG_REFERENCE (run --write)`)
    }
  }
  if (problems.length === 0 && block.trim() !== rendered.trim()) {
    problems.push('README configuration table differs from the generated table (run --write)')
  }
  return problems
}

/** Descriptor sanity: typo'd fields, duplicate rows and missing/forbidden default markers. */
function checkReference(rows, defaults, configRules) {
  const problems = []
  const seen = new Set()
  for (const row of rows) {
    const field = row?.field
    if (typeof field !== 'string' || field.trim() === '') {
      problems.push(`CONFIG_REFERENCE row has no field: ${JSON.stringify(row)}`)
      continue
    }
    if (seen.has(field)) problems.push(`CONFIG_REFERENCE documents \`${field}\` more than once`)
    seen.add(field)
    if (typeof row.meaning !== 'string' || row.meaning.trim() === '') {
      problems.push(`CONFIG_REFERENCE row for \`${field}\` has no meaning`)
    }
    if (!CONFIG_GROUP_ORDER.includes(row.group)) {
      problems.push(`CONFIG_REFERENCE row for \`${field}\` has unknown group ${JSON.stringify(row.group)}`)
    }
    const markedNone = row.defaultFrom === 'none'
    if (row.defaultFrom !== undefined && row.defaultFrom !== 'none' && row.defaultFrom !== 'schema') {
      problems.push(`CONFIG_REFERENCE row for \`${field}\` has invalid defaultFrom ${JSON.stringify(row.defaultFrom)} (use 'none' or omit it)`)
    }
    const normalized = Object.hasOwn(defaults, field)
    const normalizedValue = normalized ? defaults[field] : undefined
    const hasRule = Object.hasOwn(configRules, field)
    if (!normalized && !hasRule) {
      problems.push(`documented field \`${field}\` is neither a normalizeConfig key nor a CONFIG_RULES key (misspelled field name?)`)
      continue
    }
    if (normalizedValue !== undefined) {
      if (markedNone) problems.push(`\`${field}\` is marked defaultFrom:'none' but normalizeConfig returns a default (${JSON.stringify(normalizedValue)})`)
      continue
    }
    if (!markedNone) {
      problems.push(`\`${field}\` has no defined schema default; mark its descriptor with defaultFrom:'none'`)
    }
  }
  return problems
}

/**
 * Check README.md against the live config surfaces.
 *
 * @param {object} options
 * @param {string} options.root repository root (README.md + cordis.patch.yml)
 * @param {Array} [options.rows] descriptor override (tests)
 * @param {object} [options.defaults] normalizer output override (tests)
 * @param {object} [options.configRules] CONFIG_RULES override (tests)
 * @returns {{ ok: boolean, problems: string[], table: string, rows: number, shippedKeys: string[], defaults: object, shipped: object }}
 */
export function checkConfigDocs({
  root = process.cwd(),
  rows = CONFIG_REFERENCE,
  defaults = normalizeConfig({}, {}),
  configRules = CONFIG_RULES,
} = {}) {
  const problems = []
  const readmePath = join(root, 'README.md')
  const ymlPath = join(root, 'cordis.patch.yml')

  let readme = ''
  try {
    readme = readFileSync(readmePath, 'utf8')
  } catch (error) {
    problems.push(`cannot read ${readmePath}: ${error.message}`)
  }

  let shipped = {}
  try {
    shipped = parseCordisPatchConfig(readFileSync(ymlPath, 'utf8'))
  } catch (error) {
    problems.push(`cannot parse ${ymlPath}: ${error.message}`)
  }

  const table = renderConfigTable({ rows, defaults, shipped })
  const documented = new Set(rows.map((row) => row.field))

  // Descriptor sanity first: a typo here makes every later message misleading.
  problems.push(...checkReference(rows, defaults, configRules))

  // A key the bundled row sets but the table does not mention is exactly the
  // drift that shipped `prewarmDaemon: true` behind a README saying false.
  for (const key of Object.keys(shipped)) {
    if (!documented.has(key)) problems.push(`cordis.patch.yml ships \`${key}\`, but no documented row exists for it (add one to CONFIG_REFERENCE)`)
  }

  // Every accepted shared-config key must be explained; validate.js is the
  // authority on what a user may put in ~/.hindsight/coding-agent.json.
  for (const key of Object.keys(configRules)) {
    if (!documented.has(key)) problems.push(`CONFIG_RULES key \`${key}\` has no documented row (add one to CONFIG_REFERENCE)`)
  }

  // The reverse direction: a new normalizeConfig field must not ship docs-less.
  for (const key of Object.keys(defaults)) {
    if (!documented.has(key)) problems.push(`normalizeConfig key \`${key}\` has no documented row (add one to CONFIG_REFERENCE)`)
  }

  // Enum-vs-integer drift is invisible in the rendered table (both are code
  // spans), so keep shipped values type-compatible with the schema default.
  for (const [key, value] of Object.entries(shipped)) {
    if (!Object.hasOwn(defaults, key)) continue
    const schema = defaults[key]
    if (schema === undefined) continue
    const shippedKind = valueKind(value)
    const schemaKind = valueKind(schema)
    if (shippedKind !== schemaKind) {
      problems.push(`cordis.patch.yml ships \`${key}\` as a ${shippedKind} but the schema default is a ${schemaKind} (a mismatched row value would be rejected by validateSettings)`)
    }
  }

  // README: the block must equal the table rendered right now. Any hand edit,
  // stale default or removed row fails here with the field name.
  const block = extractReadmeBlock(readme)
  if (block === null) {
    problems.push(`README.md is missing the generated config-table markers (${README_START_MARKER} / ${README_END_MARKER})`)
  } else {
    problems.push(...compareTableBlock(block, table))
  }

  return {
    ok: problems.length === 0,
    problems,
    table,
    rows: tableRowCount(table),
    shippedKeys: Object.keys(shipped),
    defaults,
    shipped,
  }
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Rewrite only the block between the markers. The README around it (prose,
 * other sections) is left byte-for-byte alone, so `--write` is safe to run on a
 * branch where someone else edited the surrounding documentation.
 */
export function writeConfigTable({ root = process.cwd(), rows = CONFIG_REFERENCE, defaults = normalizeConfig({}, {}) } = {}) {
  const readmePath = join(root, 'README.md')
  const readme = readFileSync(readmePath, 'utf8')
  const start = readme.indexOf(README_START_MARKER)
  const end = readme.indexOf(README_END_MARKER, start === -1 ? 0 : start + README_START_MARKER.length)
  if (start === -1 || end === -1) {
    throw new Error(`README.md has no config-table block; add ${README_START_MARKER} ... ${README_END_MARKER} under "## Configuration" first`)
  }
  const shipped = parseCordisPatchConfig(readFileSync(join(root, 'cordis.patch.yml'), 'utf8'))
  const table = renderConfigTable({ rows, defaults, shipped })
  const block = `${README_START_MARKER}\n${table}\n${README_END_MARKER}`
  const next = `${readme.slice(0, start)}${block}${readme.slice(end + README_END_MARKER.length)}`
  const changed = next !== readme
  if (changed) writeFileSync(readmePath, next)
  return { path: readmePath, changed, table, rows: tableRowCount(table) }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { root: process.cwd(), write: false, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--write') options.write = true
    else if (argument === '--json') options.json = true
    else if (argument === '--help' || argument === '-h') options.help = true
    else if (argument === '--root') {
      const value = argv[index + 1]
      if (!value) throw new UsageError('--root needs a directory')
      options.root = resolve(value)
      index += 1
    } else if (argument.startsWith('--root=')) {
      const value = argument.slice('--root='.length)
      if (!value) throw new UsageError('--root needs a directory')
      options.root = resolve(value)
    } else {
      throw new UsageError(`unknown argument: ${argument}`)
    }
  }
  return options
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    console.log(USAGE.trimEnd())
    return 0
  }
  if (options.write) {
    const result = writeConfigTable({ root: options.root })
    if (options.json) {
      console.log(JSON.stringify({ ok: true, written: result.changed, table: result.table, problems: [] }))
      return 0
    }
    console.log(`ok config docs: ${result.changed ? 'wrote' : 'left unchanged'} README configuration table (${result.rows} rows)`)
    return 0
  }
  const result = checkConfigDocs({ root: options.root })
  if (options.json) {
    console.log(JSON.stringify({ ok: result.ok, problems: result.problems, table: result.table }))
    return result.ok ? 0 : 1
  }
  if (result.ok) {
    console.log(`ok config docs: README configuration table matches schema defaults and the shipped row (${result.rows} fields, ${result.shippedKeys.length} shipped keys)`)
    return 0
  }
  console.error(`config docs: ${result.problems.length} problem(s) in ${join(options.root, 'README.md')}`)
  for (const problem of result.problems) console.error(`  - ${problem}`)
  console.error('Run `node scripts/check-config-docs.mjs --write` to regenerate the table.')
  return 1
}

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  try {
    process.exitCode = main()
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`config docs: ${error.message}`)
      console.error(USAGE.trimEnd())
      process.exitCode = 2
    } else {
      console.error(`config docs: ${error.message}`)
      process.exitCode = 1
    }
  }
}

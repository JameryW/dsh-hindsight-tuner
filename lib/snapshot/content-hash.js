/**
 * Deterministic content hashing for the strict memory snapshot.
 *
 * The frozen-bank A/B protocol only means something when "the same bank" can be
 * proven. `eval/bank.mjs` fingerprints the Pages *tree* and the bank stats, but
 * page bodies are not part of the tree at all, so rewriting a body while keeping
 * the node count was invisible to the guard. This module owns the hashing rules
 * that close that gap, and nothing else: no HTTP, no file I/O, no logging.
 *
 * The rules are frozen by the `memory-snapshot@1` schema:
 *
 * - Canonical JSON is recursively key-sorted, arrays keep their order, and
 *   `undefined` object members are dropped. This is deliberately byte-identical
 *   to the canonicalisation used by `eval/bank.mjs` format@2 fingerprints: a
 *   strict snapshot must never contradict an already stored baseline, and the
 *   two implementations are cross-checked in `test/snapshot.mjs` so they cannot
 *   drift apart silently.
 *
 * - A page body hash is sha256 over the exact UTF-8 body after normalising
 *   CRLF pairs to LF. Nothing else is normalised: whitespace is never trimmed,
 *   Markdown is never parsed, and a lone `\r` is preserved. A byte change a
 *   reader could see must change the hash; a checkout-only rewrite (Git on
 *   Windows) must not.
 *
 * Keeping this in `lib/` rather than `eval/` matters because the same rules are
 * used by the runtime-facing `/hindsight snapshot` command, while the eval layer
 * must stay a thin HTTP/report wrapper.
 */

import { createHash } from 'node:crypto'

/**
 * Recursively key-sorted JSON string. Arrays keep their order.
 *
 * `undefined` object members are dropped (as `JSON.stringify` would) and a
 * top-level `undefined` encodes as `null`, exactly like `canonicalJson` in
 * `eval/bank.mjs`. Do not "improve" this function: stored format@2 fingerprint
 * files are digest-compared as bytes, so any change here silently invalidates
 * every existing baseline.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? 'null' : encoded
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    let out = `[${canonicalJson(value[0])}`
    for (let i = 1; i < value.length; i += 1) out += `,${canonicalJson(value[i])}`
    return `${out}]`
  }
  const keys = Object.keys(value)
  keys.sort()
  let out = '{'
  let first = true
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const prop = value[key]
    if (prop === undefined) continue
    out += first ? `${JSON.stringify(key)}:${canonicalJson(prop)}` : `,${JSON.stringify(key)}:${canonicalJson(prop)}`
    first = false
  }
  return `${out}}`
}

/**
 * Lowercase sha256 hex digest of a UTF-8 string.
 *
 * Text in, digest out: callers that need to hash a structure must
 * `canonicalJson()` it first, which keeps the encoding decision explicit.
 *
 * @param {string} text
 * @returns {string} 64 lowercase hex characters
 */
export function sha256Hex(text) {
  if (typeof text !== 'string') {
    throw new TypeError(`sha256Hex requires a string (got ${typeof text})`)
  }
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Normalise line endings only: every CRLF pair becomes LF.
 *
 * Deliberately not a Markdown or whitespace canonicaliser. Trimming would make
 * a leading/trailing-space edit undetectable, and collapsing blank lines would
 * make a paragraph split undetectable, both of which are real content changes
 * in a memory page. A lone `\r` (classic Mac line ending) is left alone because
 * Hindsight stores Markdown, not arbitrary binaries, and rewriting it would be
 * a content change we cannot justify.
 *
 * @param {string} body
 * @returns {string}
 */
export function normalizePageBody(body) {
  if (typeof body !== 'string') {
    throw new TypeError(`normalizePageBody requires a string body (got ${body === null ? 'null' : typeof body})`)
  }
  return body.includes('\r') ? body.replace(/\r\n/g, '\n') : body
}

/** Locale-independent comparison so ordering never depends on the host ICU. */
function comparePageId(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * Hash page bodies into the manifest's canonical per-page digest list.
 *
 * The result is sorted by page id with a code-unit comparison (not
 * `localeCompare`), so two machines scanning the same bank in a different tree
 * order produce byte-identical manifests. That determinism is what lets the
 * root hash be compared as a plain string.
 *
 * Duplicate ids and non-string bodies are rejected instead of silently
 * deduplicated: a caller that mixes two page trees together would otherwise get
 * a snapshot that quietly covers only one of the duplicates.
 *
 * @param {Array<{id: string, path?: string, name?: string, body: string}>} entries
 * @returns {Array<{id: string, path: string, name: string, bodyHash: string}>}
 */
export function hashPageBodies(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('hashPageBodies requires an array of {id, path, name, body} entries')
  }
  const seen = new Set()
  const hashed = []
  for (const [index, entry] of entries.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`hashPageBodies: entries[${index}] must be an object`)
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id) {
      throw new TypeError(`hashPageBodies: entries[${index}].id must be a non-empty string`)
    }
    if (seen.has(id)) {
      throw new Error(`hashPageBodies: duplicate page id ${JSON.stringify(id)}; page ids must be unique`)
    }
    seen.add(id)
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id
    const path = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : name
    hashed.push({
      id,
      path,
      name,
      bodyHash: sha256Hex(normalizePageBody(entry.body)),
    })
  }
  hashed.sort((a, b) => comparePageId(a.id, b.id))
  return hashed
}

/**
 * sha256 of the canonical JSON of a Pages tree.
 *
 * The caller decides which projection is content-relevant: `eval/bank.mjs`
 * passes the format@2 tree with per-page refresh metadata (`timestamp`,
 * `is_stale`, `last_refresh_failed_at`) already stripped, so a refresh cron
 * rewriting those fields is not reported as memory drift. Hashing the raw tree
 * here would immediately contradict the format@2 semantics the release keeps.
 *
 * @param {unknown} tree
 * @returns {string} 64 lowercase hex characters
 */
export function hashTree(tree) {
  return sha256Hex(canonicalJson(tree))
}

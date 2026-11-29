/**
 * Pure-FS Git metadata, object, packfile v2, commit log, and index reader.
 *
 * Uses only Node built-ins (`node:fs`, `node:path`, `node:zlib`) so runtime
 * indexing, HEAD resolution, codebase surveys, and eval leak cutoffs work
 * cleanly without spawning the external `git` CLI on hot paths. Any
 * unsupported repository layout (such as SHA-256 repos, split-index, or
 * incomplete shallow clones) returns `null` so callers can fall back cleanly.
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'

const MAX_OBJECT_BYTES = 8 * 1024 * 1024
const PACK_IDX_MAGIC = 0xff744f63
const OBJ_TYPES = Object.freeze({ 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' })
const HEX_RE = /^[0-9a-f]{7,40}$/i
const HEX_40_RE = /^[0-9a-f]{40}$/i
// A detached HEAD stores the object id itself: 40 hex in SHA-1 repositories, 64
// in SHA-256 repositories. Either one means "no branch is checked out".
const HEX_OBJECT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const CONTROL_RE = /[\u0000-\u001f\u007f]/
// The fact model bounds `scope.branch` at 256 characters; a longer value cannot
// be a branch name we would want to compare against, so the probe reports null
// instead of truncating into a plausible-looking branch.
const MAX_BRANCH_CHARS = 256
const MAX_DELTA_DEPTH = 16
const MAX_TAG_DEPTH = 4
const MAX_WALK_COMMITS = 4096

function resolveCommonDir(gitDir, env) {
  const envCommon = typeof env?.GIT_COMMON_DIR === 'string' && env.GIT_COMMON_DIR.trim()
    ? env.GIT_COMMON_DIR.trim()
    : null
  if (envCommon) {
    return isAbsolute(envCommon) ? envCommon : resolve(gitDir, envCommon)
  }
  try {
    const commonFile = join(gitDir, 'commondir')
    if (existsSync(commonFile)) {
      const rel = readFileSync(commonFile, 'utf8').trim()
      if (rel) return isAbsolute(rel) ? rel : resolve(gitDir, rel)
    }
  } catch {
    // Fall back to gitDir when commondir is absent or unreadable.
  }
  return gitDir
}

/** Resolve `{ root, gitDir, commonDir }` for `cwd`, or `null` outside Git. */
export function resolveGitDirs(cwd = process.cwd(), env = process.env) {
  const start = resolve(cwd || process.cwd())
  const envGitDir = typeof env?.GIT_DIR === 'string' && env.GIT_DIR.trim()
    ? env.GIT_DIR.trim()
    : null
  if (envGitDir) {
    const gitDir = isAbsolute(envGitDir) ? envGitDir : resolve(start, envGitDir)
    if (!existsSync(gitDir)) return null
    return {
      root: start,
      gitDir,
      commonDir: resolveCommonDir(gitDir, env),
    }
  }

  let current = start
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = join(current, '.git')
    let info = null
    try {
      info = lstatSync(dotGit)
    } catch {
      info = null
    }
    if (info) {
      let gitDir = null
      try {
        const target = info.isSymbolicLink() ? statSync(dotGit) : info
        if (target.isDirectory()) {
          gitDir = dotGit
        } else if (target.isFile()) {
          const pointer = readFileSync(dotGit, 'utf8')
          const match = /^gitdir:\s*(.+)$/im.exec(pointer)
          if (match) {
            const rawDir = match[1].trim()
            gitDir = isAbsolute(rawDir) ? rawDir : resolve(current, rawDir)
          }
        }
      } catch {
        return null
      }
      if (!gitDir || !existsSync(gitDir)) return null
      return {
        root: current,
        gitDir,
        commonDir: resolveCommonDir(gitDir, env),
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function readRefFromBases(dirs, refName) {
  if (!refName || refName.includes('..') || isAbsolute(refName)) return null
  const bases = dirs.commonDir === dirs.gitDir ? [dirs.gitDir] : [dirs.gitDir, dirs.commonDir]
  for (const base of bases) {
    const refPath = join(base, refName)
    try {
      if (existsSync(refPath)) {
        const raw = readFileSync(refPath, 'utf8').trim()
        if (HEX_RE.test(raw)) return raw.toLowerCase()
      }
    } catch {
      // Try next base or packed-refs.
    }
  }

  const packedPath = join(dirs.commonDir, 'packed-refs')
  try {
    if (existsSync(packedPath)) {
      const packed = readFileSync(packedPath, 'utf8')
      for (const line of packed.split(/\r?\n/)) {
        if (!line || line[0] === '#' || line[0] === '^') continue
        const space = line.indexOf(' ')
        if (space <= 0) continue
        const ref = line.slice(space + 1).trim()
        if (ref === refName) {
          const sha = line.slice(0, space).trim()
          if (HEX_RE.test(sha)) return sha.toLowerCase()
        }
      }
    }
  } catch {
    return null
  }
  return null
}

/** Resolve a ref (`HEAD`, `refs/...`, branch, or tag) or hex SHA inside `dirs`. */
export function resolveGitRefFs(dirs, refOrSha = 'HEAD') {
  if (!dirs || typeof refOrSha !== 'string') return null
  const token = refOrSha.trim()
  if (!token) return null
  if (HEX_40_RE.test(token)) return token.toLowerCase()

  if (token === 'HEAD') {
    try {
      const headRaw = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').trim()
      if (HEX_40_RE.test(headRaw)) return headRaw.toLowerCase()
      const refMatch = /^ref:\s*(.+)$/i.exec(headRaw)
      if (!refMatch) return null
      return readRefFromBases(dirs, refMatch[1].trim())
    } catch {
      return null
    }
  }

  const candidates = token.startsWith('refs/')
    ? [token]
    : [token, `refs/heads/${token}`, `refs/tags/${token}`, `refs/remotes/${token}`]
  for (const refName of candidates) {
    const resolved = readRefFromBases(dirs, refName)
    if (resolved) return resolved
  }
  return HEX_RE.test(token) ? token.toLowerCase() : null
}

/** Resolve the current repository HEAD SHA using only `node:fs`. */
export function resolveGitHeadFs(cwd = process.cwd(), env = process.env) {
  const dirs = resolveGitDirs(cwd, env)
  if (!dirs) return null
  return resolveGitRefFs(dirs, 'HEAD')
}

/**
 * Resolve the branch currently checked out in `cwd` using only `node:fs`.
 *
 * This is the branch-name sibling of `resolveGitHeadFs`: it reads
 * `<gitDir>/HEAD` directly instead of spawning `git rev-parse --abbrev-ref HEAD`,
 * because this module's contract is "no external `git` CLI on hot paths" and the
 * branch is a plain symbolic-ref file. The observable answer matches `rev-parse`
 * for a normal checkout. Deliberate differences are documented because the fact
 * invalidation path consumes this:
 *
 *   - Detached HEAD (HEAD holds an object id) returns `null`; there is no branch
 *     to compare, and callers must treat a branch-scoped fact as unknown rather
 *     than matching it.
 *   - An unborn branch (fresh `git init`, no commits yet) still reports its
 *     checked-out name where `rev-parse --abbrev-ref HEAD` fails on an ambiguous
 *     HEAD. "Which branch is this work on?" is answerable from the symbolic ref.
 *   - A symbolic HEAD that does not point at `refs/heads/*`, an unsupported
 *     repository layout, any read error, and an explicit non-string `cwd` return
 *     `null` (never a silent fall back to the process cwd).
 *
 * The name is bounded (256 characters, the fact model's `scope.branch` limit),
 * trimmed, and control characters are rejected. The function never throws and
 * never writes.
 *
 * @param {string} [cwd] directory inside the repository
 * @param {NodeJS.ProcessEnv} [env] environment for repository discovery (`GIT_DIR`)
 * @returns {string|null} branch name (`main`, `feature/x`) or `null`
 */
export function resolveGitBranchFs(cwd = process.cwd(), env = process.env) {
  try {
    // Stricter than `resolveGitHeadFs`: an explicit non-string cwd returns null
    // instead of silently falling back to the process cwd. Branch validity must
    // never compare against a repository the caller did not name.
    if (typeof cwd !== 'string' || cwd === '') return null
    const dirs = resolveGitDirs(cwd, env)
    if (!dirs) return null
    const head = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').trim()
    if (HEX_OBJECT_RE.test(head)) return null
    const match = /^ref:\s*refs\/heads\/(.+)$/i.exec(head)
    if (!match) return null
    const branch = match[1].trim()
    if (!branch || branch.length > MAX_BRANCH_CHARS || CONTROL_RE.test(branch)) return null
    return branch
  } catch {
    return null
  }
}

function readLooseMatches(dirs, prefix) {
  const fan = prefix.slice(0, 2)
  const restPrefix = prefix.slice(2)
  const bases = dirs.commonDir === dirs.gitDir ? [dirs.gitDir] : [dirs.gitDir, dirs.commonDir]
  const hits = new Map()
  for (const base of bases) {
    const dir = join(base, 'objects', fan)
    if (prefix.length === 40) {
      const fullPath = join(dir, restPrefix)
      if (existsSync(fullPath) && !hits.has(prefix)) {
        hits.set(prefix, fullPath)
      }
      continue
    }
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (name.length === 38 && /^[0-9a-f]{38}$/i.test(name) && name.toLowerCase().startsWith(restPrefix)) {
        const fullSha = `${fan}${name.toLowerCase()}`
        if (!hits.has(fullSha)) hits.set(fullSha, join(dir, name))
      }
    }
  }
  return hits
}

function parseLooseObject(filePath, sha) {
  try {
    const inflated = inflateSync(readFileSync(filePath), { maxOutputLength: MAX_OBJECT_BYTES })
    const nul = inflated.indexOf(0)
    if (nul <= 0) return null
    const header = inflated.subarray(0, nul).toString('utf8')
    const space = header.indexOf(' ')
    if (space <= 0) return null
    const type = header.slice(0, space)
    const body = inflated.subarray(nul + 1)
    return { sha, type, body }
  } catch {
    return null
  }
}

function listPackIndexes(dirs) {
  const bases = dirs.commonDir === dirs.gitDir ? [dirs.gitDir] : [dirs.gitDir, dirs.commonDir]
  const seen = new Set()
  const list = []
  for (const base of bases) {
    const packDir = join(base, 'objects', 'pack')
    let entries
    try {
      entries = readdirSync(packDir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!name.endsWith('.idx')) continue
      const idxPath = join(packDir, name)
      const packPath = join(packDir, `${name.slice(0, -4)}.pack`)
      if (seen.has(packPath) || !existsSync(packPath)) continue
      seen.add(packPath)
      list.push({ idxPath, packPath })
    }
  }
  return list
}

function searchPackIdx(idxBuf, prefix) {
  if (idxBuf.length < 1032) return []
  if (idxBuf.readUInt32BE(0) !== PACK_IDX_MAGIC) return []
  if (idxBuf.readUInt32BE(4) !== 2) return []
  const total = idxBuf.readUInt32BE(8 + 255 * 4)
  const shaTableOffset = 1032
  const crcTableOffset = shaTableOffset + total * 20
  const offTableOffset = crcTableOffset + total * 4
  const largeOffTableOffset = offTableOffset + total * 4
  if (idxBuf.length < largeOffTableOffset + 40) return []

  const fanByte = Number.parseInt(prefix.slice(0, 2), 16)
  if (!Number.isInteger(fanByte) || fanByte < 0 || fanByte > 255) return []
  const start = fanByte === 0 ? 0 : idxBuf.readUInt32BE(8 + (fanByte - 1) * 4)
  const end = idxBuf.readUInt32BE(8 + fanByte * 4)
  if (end <= start || end > total) return []

  const matches = []
  let lo = start
  let hi = end - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const shaHex = idxBuf.subarray(shaTableOffset + mid * 20, shaTableOffset + (mid + 1) * 20).toString('hex')
    if (shaHex.startsWith(prefix)) {
      hit = mid
      break
    }
    if (shaHex < prefix) lo = mid + 1
    else hi = mid - 1
  }
  if (hit < 0) return []

  let left = hit
  while (left > start) {
    const prevHex = idxBuf.subarray(shaTableOffset + (left - 1) * 20, shaTableOffset + left * 20).toString('hex')
    if (!prevHex.startsWith(prefix)) break
    left -= 1
  }
  let right = hit
  while (right + 1 < end) {
    const nextHex = idxBuf.subarray(shaTableOffset + (right + 1) * 20, shaTableOffset + (right + 2) * 20).toString('hex')
    if (!nextHex.startsWith(prefix)) break
    right += 1
  }

  for (let i = left; i <= right; i += 1) {
    const sha = idxBuf.subarray(shaTableOffset + i * 20, shaTableOffset + (i + 1) * 20).toString('hex')
    const off32 = idxBuf.readUInt32BE(offTableOffset + i * 4)
    let packOffset = off32
    if ((off32 & 0x80000000) !== 0) {
      const largeIdx = off32 & 0x7fffffff
      const pos64 = largeOffTableOffset + largeIdx * 8
      if (pos64 + 8 > idxBuf.length - 40) return []
      packOffset = Number(idxBuf.readBigUInt64BE(pos64))
    }
    matches.push({ sha, packOffset })
    if (matches.length > 2) break
  }
  return matches
}

function readPackRange(fd, packSize, offset, length) {
  const safeLen = Math.min(length, Math.max(0, packSize - offset))
  if (safeLen <= 0) return null
  const buf = Buffer.allocUnsafe(safeLen)
  let filled = 0
  while (filled < safeLen) {
    const n = readSync(fd, buf, filled, safeLen - filled, offset + filled)
    if (n <= 0) break
    filled += n
  }
  return filled > 0 ? buf.subarray(0, filled) : null
}

function parseDeltaVarint(buf, pos) {
  let value = 0
  let shift = 0
  let cursor = pos
  while (cursor < buf.length) {
    const byte = buf[cursor]
    cursor += 1
    value += (byte & 0x7f) * (2 ** shift)
    shift += 7
    if ((byte & 0x80) === 0) return { value, pos: cursor }
  }
  return null
}

function applyGitDelta(baseBuf, deltaBuf) {
  const src = parseDeltaVarint(deltaBuf, 0)
  if (!src || src.value !== baseBuf.length) return null
  const tgt = parseDeltaVarint(deltaBuf, src.pos)
  if (!tgt || tgt.value > MAX_OBJECT_BYTES) return null

  const out = Buffer.allocUnsafe(tgt.value)
  let p = tgt.pos
  let outPos = 0

  while (p < deltaBuf.length) {
    const cmd = deltaBuf[p]
    p += 1
    if ((cmd & 0x80) !== 0) {
      let cpOff = 0
      let cpSize = 0
      if (cmd & 0x01) { if (p >= deltaBuf.length) return null; cpOff |= deltaBuf[p++] }
      if (cmd & 0x02) { if (p >= deltaBuf.length) return null; cpOff |= deltaBuf[p++] << 8 }
      if (cmd & 0x04) { if (p >= deltaBuf.length) return null; cpOff |= deltaBuf[p++] << 16 }
      if (cmd & 0x08) { if (p >= deltaBuf.length) return null; cpOff |= (deltaBuf[p++] << 24) >>> 0 }
      if (cmd & 0x10) { if (p >= deltaBuf.length) return null; cpSize |= deltaBuf[p++] }
      if (cmd & 0x20) { if (p >= deltaBuf.length) return null; cpSize |= deltaBuf[p++] << 8 }
      if (cmd & 0x40) { if (p >= deltaBuf.length) return null; cpSize |= deltaBuf[p++] << 16 }
      if (cpSize === 0) cpSize = 0x10000
      if (cpOff + cpSize > baseBuf.length || outPos + cpSize > tgt.value) return null
      baseBuf.copy(out, outPos, cpOff, cpOff + cpSize)
      outPos += cpSize
    } else if (cmd > 0) {
      if (p + cmd > deltaBuf.length || outPos + cmd > tgt.value) return null
      deltaBuf.copy(out, outPos, p, p + cmd)
      p += cmd
      outPos += cmd
    } else {
      return null
    }
  }

  return outPos === tgt.value ? out : null
}

function readPackEntryAtOffset(dirs, packPath, packOffset, sha, depth = 0) {
  if (depth > MAX_DELTA_DEPTH || packOffset < 12) return null
  let fd = null
  try {
    fd = openSync(packPath, 'r')
    const packSize = fstatSync(fd).size
    if (packOffset >= packSize - 20) return null

    let windowSize = 64 * 1024
    while (windowSize <= MAX_OBJECT_BYTES + 4096) {
      const win = readPackRange(fd, packSize, packOffset, windowSize)
      if (!win || win.length < 2) return null

      let pos = 0
      let byte = win[pos]
      pos += 1
      const typeCode = (byte >> 4) & 7
      while ((byte & 0x80) !== 0) {
        if (pos >= win.length) return null
        byte = win[pos]
        pos += 1
      }

      let relOff = null
      let refBaseSha = null
      if (typeCode === 6) {
        if (pos >= win.length) return null
        let offByte = win[pos]
        pos += 1
        relOff = offByte & 0x7f
        while ((offByte & 0x80) !== 0) {
          if (pos >= win.length) return null
          offByte = win[pos]
          pos += 1
          relOff = ((relOff + 1) * 128) + (offByte & 0x7f)
        }
      } else if (typeCode === 7) {
        if (pos + 20 > win.length) return null
        refBaseSha = win.subarray(pos, pos + 20).toString('hex')
        pos += 20
      } else if (!OBJ_TYPES[typeCode]) {
        return null
      }

      let payload
      try {
        payload = inflateSync(win.subarray(pos), { maxOutputLength: MAX_OBJECT_BYTES })
      } catch (err) {
        const canRetryLarger = (err?.code === 'Z_BUF_ERROR' || /unexpected end of file/i.test(String(err?.message ?? '')))
          && packOffset + win.length < packSize - 20
        if (canRetryLarger) {
          windowSize *= 2
          continue
        }
        return null
      }

      if (typeCode === 6) {
        closeSync(fd)
        fd = null
        const base = readPackEntryAtOffset(dirs, packPath, packOffset - relOff, '', depth + 1)
        if (!base) return null
        const reconstructed = applyGitDelta(base.body, payload)
        return reconstructed ? { sha, type: base.type, body: reconstructed } : null
      }
      if (typeCode === 7) {
        closeSync(fd)
        fd = null
        const base = readGitObjectInternal(dirs, refBaseSha, depth + 1)
        if (!base) return null
        const reconstructed = applyGitDelta(base.body, payload)
        return reconstructed ? { sha, type: base.type, body: reconstructed } : null
      }
      return { sha, type: OBJ_TYPES[typeCode], body: payload }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function readGitObjectInternal(dirs, shaOrPrefix, depth = 0) {
  if (!dirs || typeof shaOrPrefix !== 'string') return null
  const prefix = shaOrPrefix.trim().toLowerCase()
  if (!HEX_RE.test(prefix)) return null

  const looseHits = readLooseMatches(dirs, prefix)
  if (looseHits.size > 1) return null
  if (looseHits.size === 1 && prefix.length === 40) {
    const [sha, path] = looseHits.entries().next().value
    return parseLooseObject(path, sha)
  }

  const packMatches = []
  for (const { idxPath, packPath } of listPackIndexes(dirs)) {
    let idxBuf
    try {
      idxBuf = readFileSync(idxPath)
    } catch {
      continue
    }
    const found = searchPackIdx(idxBuf, prefix)
    for (const hit of found) {
      packMatches.push({ ...hit, packPath })
      if (packMatches.length > 2) break
    }
  }

  const distinctShas = new Set([...looseHits.keys(), ...packMatches.map((m) => m.sha)])
  if (distinctShas.size !== 1) return null

  if (looseHits.size === 1) {
    const [sha, path] = looseHits.entries().next().value
    return parseLooseObject(path, sha)
  }
  const hit = packMatches[0]
  return readPackEntryAtOffset(dirs, hit.packPath, hit.packOffset, hit.sha, depth)
}

/** Read a loose or packed v2 Git object `{ sha, type, body }` by 7..40-char hex SHA prefix. */
export function readGitObjectFs(cwdOrDirs, shaOrPrefix, env = process.env) {
  const dirs = typeof cwdOrDirs === 'string' ? resolveGitDirs(cwdOrDirs, env) : cwdOrDirs
  if (!dirs) return null
  return readGitObjectInternal(dirs, shaOrPrefix, 0)
}

function formatCommitterIso(committerLine) {
  const match = /\s(\d+)\s+([+-])(\d{2})(\d{2})\s*$/.exec(committerLine)
  if (!match) return { committerIso: '', committerEpochMs: 0 }
  const sec = Number(match[1])
  if (!Number.isFinite(sec)) return { committerIso: '', committerEpochMs: 0 }
  const signStr = match[2]
  const tzHours = Number(match[3])
  const tzMins = Number(match[4])
  const sign = signStr === '-' ? -1 : 1
  const offsetMin = sign * (tzHours * 60 + tzMins)
  const shifted = new Date((sec + offsetMin * 60) * 1000)
  if (Number.isNaN(shifted.getTime())) return { committerIso: '', committerEpochMs: 0 }
  const pad2 = (n) => String(n).padStart(2, '0')
  const tzSuffix = tzHours === 0 && tzMins === 0 ? 'Z' : `${signStr}${pad2(tzHours)}:${pad2(tzMins)}`
  const iso = `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`
    + `T${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}:${pad2(shifted.getUTCSeconds())}`
    + tzSuffix
  return { committerIso: iso, committerEpochMs: sec * 1000 }
}

/** Read and parse a Git commit object (peeling annotated tags) via `node:fs`. */
export function readGitCommitFs(cwdOrDirs, shaOrRef, env = process.env) {
  const dirs = typeof cwdOrDirs === 'string' ? resolveGitDirs(cwdOrDirs, env) : cwdOrDirs
  if (!dirs || typeof shaOrRef !== 'string') return null
  const token = shaOrRef.trim()
  if (!token) return null

  let currentId = HEX_40_RE.test(token)
    ? token.toLowerCase()
    : (resolveGitRefFs(dirs, token) ?? (HEX_RE.test(token) ? token.toLowerCase() : null))
  if (!currentId) return null

  let obj = readGitObjectInternal(dirs, currentId, 0)
  for (let tagDepth = 0; obj && obj.type === 'tag' && tagDepth < MAX_TAG_DEPTH; tagDepth += 1) {
    const tagText = obj.body.toString('utf8')
    const targetMatch = /^object\s+([0-9a-f]{40})$/im.exec(tagText)
    if (!targetMatch) return null
    currentId = targetMatch[1].toLowerCase()
    obj = readGitObjectInternal(dirs, currentId, 0)
  }
  if (!obj || obj.type !== 'commit') return null

  const text = obj.body.toString('utf8')
  const splitIdx = text.indexOf('\n\n')
  const headerPart = splitIdx >= 0 ? text.slice(0, splitIdx) : text
  const messagePart = splitIdx >= 0 ? text.slice(splitIdx + 2) : ''

  let tree = ''
  const parents = []
  let author = ''
  let committer = ''
  for (const line of headerPart.split('\n')) {
    if (line.startsWith('tree ')) tree = line.slice(5).trim()
    else if (line.startsWith('parent ')) parents.push(line.slice(7).trim().toLowerCase())
    else if (line.startsWith('author ')) author = line.slice(7)
    else if (line.startsWith('committer ')) committer = line.slice(10)
  }

  const normalizedMsg = messagePart.replace(/\r\n/g, '\n').trim()
  const firstNl = normalizedMsg.indexOf('\n')
  const subject = (firstNl >= 0 ? normalizedMsg.slice(0, firstNl) : normalizedMsg).trim()
  const body = (firstNl >= 0 ? normalizedMsg.slice(firstNl + 1) : '').trim()
  const { committerIso, committerEpochMs } = formatCommitterIso(committer)

  return {
    sha: obj.sha,
    tree,
    parents,
    author,
    committer,
    committerIso,
    committerEpochMs,
    subject,
    body,
  }
}

/** Return the `%cI`-equivalent committer ISO timestamp for a commit, or `null`. */
export function readGitCommitTimeFs(cwd, shaOrRef, env = process.env) {
  const dirs = resolveGitDirs(cwd, env)
  if (!dirs) return null
  const commit = readGitCommitFs(dirs, shaOrRef, env)
  return commit?.committerIso || null
}

function collectAncestorsBounded(dirs, startSha, targetSha = null, cache = new Map()) {
  const visited = new Set()
  const queue = [startSha]
  let idx = 0
  let foundTarget = targetSha ? startSha === targetSha : false
  while (idx < queue.length) {
    if (visited.size >= MAX_WALK_COMMITS) return { ok: false, visited, foundTarget }
    const sha = queue[idx++]
    if (visited.has(sha)) continue
    visited.add(sha)
    if (targetSha && sha === targetSha) foundTarget = true
    let commit = cache.get(sha)
    if (!commit) {
      commit = readGitCommitFs(dirs, sha)
      if (!commit) return { ok: false, visited, foundTarget }
      cache.set(sha, commit)
    }
    for (const parent of commit.parents) {
      if (!visited.has(parent)) queue.push(parent)
    }
  }
  return { ok: true, visited, foundTarget }
}

/**
 * Walk commits from `HEAD` cleanly using `node:fs` without invoking `git`.
 * Returns `null` when commit history exceeds bounds or uses an unsupported
 * repository format so callers can fall back to the `git` binary.
 */
export function walkGitLogFs(cwd = process.cwd(), { sinceSha = null, limit = 30, noMerges = true, env = process.env } = {}) {
  const dirs = resolveGitDirs(cwd, env)
  if (!dirs) return { headSha: null, notGit: true, upToDate: false, rangeValid: false, items: [] }
  const headSha = resolveGitRefFs(dirs, 'HEAD')
  if (!headSha) return { headSha: null, notGit: true, upToDate: false, rangeValid: false, items: [] }

  const cache = new Map()
  const headCommit = readGitCommitFs(dirs, headSha, env)
  if (!headCommit) return null
  cache.set(headSha, headCommit)

  const clampedLimit = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 30))
  const cleanSince = typeof sinceSha === 'string' && HEX_RE.test(sinceSha.trim()) ? sinceSha.trim() : null
  let excluded = new Set()
  let rangeValid = false

  if (cleanSince) {
    const sinceCommit = readGitCommitFs(dirs, cleanSince, env)
    if (!sinceCommit) return null
    cache.set(sinceCommit.sha, sinceCommit)
    if (sinceCommit.sha === headSha) {
      return { headSha, notGit: false, upToDate: true, rangeValid: true, items: [] }
    }
    const check = collectAncestorsBounded(dirs, headSha, sinceCommit.sha, cache)
    if (!check.ok) return null
    if (check.foundTarget) {
      const exclWalk = collectAncestorsBounded(dirs, sinceCommit.sha, null, cache)
      if (!exclWalk.ok) return null
      excluded = exclWalk.visited
      rangeValid = true
    }
  }

  const frontier = [headCommit]
  const enqueued = new Set([headSha])
  const visited = new Set()
  const items = []

  while (frontier.length > 0 && items.length < clampedLimit) {
    if (visited.size >= MAX_WALK_COMMITS) return null
    frontier.sort((a, b) => b.committerEpochMs - a.committerEpochMs)
    const commit = frontier.shift()
    if (visited.has(commit.sha) || excluded.has(commit.sha)) continue
    visited.add(commit.sha)

    if (!noMerges || commit.parents.length <= 1) {
      items.push({
        sha: commit.sha,
        iso: commit.committerIso,
        subject: commit.subject,
        body: commit.body,
      })
    }

    for (const parentSha of commit.parents) {
      if (excluded.has(parentSha) || enqueued.has(parentSha)) continue
      let parentCommit = cache.get(parentSha)
      if (!parentCommit) {
        parentCommit = readGitCommitFs(dirs, parentSha, env)
        if (!parentCommit) return null
        cache.set(parentSha, parentCommit)
      }
      enqueued.add(parentSha)
      frontier.push(parentCommit)
    }
  }

  return {
    headSha,
    notGit: false,
    upToDate: false,
    rangeValid,
    items,
  }
}

/** Read tracked file paths directly from `.git/index` (v2/v3), or `null` to fall back. */
export function readGitIndexFilesFs(cwd = process.cwd(), maxFiles = 250, env = process.env) {
  const dirs = resolveGitDirs(cwd, env)
  if (!dirs) return null
  const indexPath = join(dirs.gitDir, 'index')
  let buf
  try {
    buf = readFileSync(indexPath)
  } catch {
    return null
  }
  if (buf.length < 32) return null
  if (buf.subarray(0, 4).toString('ascii') !== 'DIRC') return null
  const version = buf.readUInt32BE(4)
  if (version !== 2 && version !== 3) return null
  const count = buf.readUInt32BE(8)
  const cap = Math.max(1, Math.min(5000, Number.isFinite(Number(maxFiles)) ? Math.trunc(Number(maxFiles)) : 250))

  const files = []
  let off = 12
  const contentEnd = buf.length - 20
  for (let i = 0; i < count; i += 1) {
    if (off + 62 > contentEnd) return null
    const flags = buf.readUInt16BE(off + 60)
    const stage = (flags >> 12) & 0x3
    const hdrLen = version >= 3 && (flags & 0x4000) !== 0 ? 64 : 62
    if (off + hdrLen > contentEnd) return null
    const nul = buf.indexOf(0, off + hdrLen)
    if (nul < 0 || nul >= contentEnd) return null
    if (stage <= 1 && files.length < cap) {
      const name = buf.subarray(off + hdrLen, nul).toString('utf8').replace(/\\/g, '/')
      if (name) files.push(name)
    }
    const nameLen = nul - (off + hdrLen)
    off += (hdrLen + nameLen + 8) & ~7
    if (off > contentEnd) return null
  }

  // Validate extension headers: any lowercase first byte marks a mandatory
  // extension (e.g., split-index 'link' or sparse-dir 'sdir'); delegate to CLI.
  let extOff = off
  while (extOff + 8 <= contentEnd) {
    const firstByte = buf[extOff]
    if (firstByte >= 0x61 && firstByte <= 0x7a) return null
    const extSize = buf.readUInt32BE(extOff + 4)
    extOff += 8 + extSize
  }

  return files
}

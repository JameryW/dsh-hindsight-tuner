/**
 * Leak-prevention assertions for the A/B harness.
 *
 * The architecture roadmap (§6, "hard constraints to write as automated
 * assertions") asks every experiment to prove, before the first run, that a
 * task can only see history that existed *before* the task started:
 *
 *  - a task that runs with memory arms must declare `asOf`, the moment its
 *    history was frozen; a missing cutoff cannot exclude future commits;
 *  - `asOf` must be a real ISO instant and not in the future;
 *  - the task's starting commit (`baseSha`) must have been created at or
 *    before `asOf`, so the starting tree cannot already contain the fix;
 *  - `exclude` (the target fix commit / PR references) must not name the
 *    starting commit — a task cannot begin from the change it is meant to make;
 *  - the starting commit must not DESCEND FROM an excluded fix commit: when the
 *    fix is an ancestor of `baseSha`, the starting tree already contains it, so
 *    the task would grade a change that is already there. The check is answered
 *    by `git merge-base --is-ancestor` (injectable for offline tests); a
 *    definite ancestry hit is a problem, an unanswerable one (git unavailable,
 *    unknown commit, timeout) is an additive warning unless
 *    `requireAncestry: true` promotes it to a problem;
 *  - the screening and confirmation sets must be disjoint: reusing the same
 *    repository checkout and prompt in both sets means the confirmation set
 *    was chosen by the very tasks it confirms, and a starting commit shared by
 *    both sets is the same leak with different bookkeeping
 *    (`baseSha` cross-set conflict).
 *
 * These are harness errors, not warnings: evidence that cannot show its own
 * cutoff is not evidence. `auditTaskLeakage` is exported so the CLI can run it
 * during `--dry-run` too, and `gitCommitTime`/`isAncestor` are injectable so the
 * selftest can exercise the rules without spending real repositories.
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { readGitCommitTimeFs } from '../lib/git-fs.js'

export const TASK_SETS = ['screening', 'confirmation']

/** Recursively key-free signature of the task's source material. */
export function taskSignature(task) {
  const cwd = task && typeof task.cwd === 'string' ? resolve(task.cwd) : ''
  const prompt = task && typeof task.prompt === 'string' ? task.prompt.trim() : ''
  return `${cwd}\u0000${prompt}`
}

const HEX_SHA = /^[0-9a-f]{7,40}$/

function sameCommitRef(left, right) {
  const a = String(left ?? '').trim().toLowerCase()
  const b = String(right ?? '').trim().toLowerCase()
  if (!a || !b) return false
  if (a === b) return true
  if (HEX_SHA.test(a) && HEX_SHA.test(b)) return a.startsWith(b) || b.startsWith(a)
  return false
}

function defaultGitCommitTime(cwd, sha) {
  const fast = readGitCommitTimeFs(cwd, sha)
  if (fast) return fast
  try {
    return (
      execFileSync('git', ['-C', cwd, 'log', '-1', '--format=%cI', sha], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null
    )
  } catch {
    // Not a git checkout, unknown commit, or git unavailable: the caller
    // records that the cutoff could not be checked rather than inventing one.
    return null
  }
}

/** An exclude entry that can be resolved as a commit object (not a PR ref/prose). */
const HEX_SHA_CANDIDATE = /^[0-9a-f]{7,40}$/i

function isCandidateSha(value) {
  return typeof value === 'string' && HEX_SHA_CANDIDATE.test(value.trim())
}

/**
 * Default ancestry check: is `ancestorSha` reachable from `descendantSha`?
 *
 * Uses `git -C <cwd> merge-base --is-ancestor <a> <d>`: exit 0 -> true, exit 1
 * -> false, anything else (git missing, unknown commit, timeout, not a
 * checkout) -> null, meaning "cannot answer". An identical commit is its own
 * ancestor, and an abbreviated SHA that equals the other's prefix names the
 * same commit, so both answer true without spending a git process.
 *
 * Exported so callers/tests can use the real implementation; `auditTaskLeakage`
 * accepts an injected replacement with the same contract.
 *
 * @param {string} cwd repository checkout to ask git about
 * @param {string} ancestorSha candidate ancestor (the excluded fix commit)
 * @param {string} descendantSha candidate descendant (the task's baseSha)
 * @returns {boolean|null}
 */
export function gitIsAncestor(cwd, ancestorSha, descendantSha) {
  const ancestor = typeof ancestorSha === 'string' ? ancestorSha.trim() : ''
  const descendant = typeof descendantSha === 'string' ? descendantSha.trim() : ''
  if (!ancestor || !descendant || typeof cwd !== 'string' || !cwd.trim()) return null
  const a = ancestor.toLowerCase()
  const d = descendant.toLowerCase()
  if (a === d) return true
  if (HEX_SHA_CANDIDATE.test(a) && HEX_SHA_CANDIDATE.test(d) && (a.startsWith(d) || d.startsWith(a))) {
    return true
  }
  try {
    execFileSync('git', ['-C', cwd, 'merge-base', '--is-ancestor', ancestor, descendant], {
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    return true
  } catch (error) {
    if (error && error.status === 1) return false
    return null
  }
}

/**
 * Audit a task list for the leak-prevention constraints.
 *
 * @param {object[]} tasks normalized task definitions
 * @param {object} [options]
 * @param {number} [options.now] current epoch milliseconds (default Date.now())
 * @param {boolean} [options.requireAsOf] reject a task without `asOf`; the
 *   harness sets this whenever a memory arm is selected
 * @param {Function} [options.gitCommitTime] (cwd, sha) => ISO string | null
 * @param {Function} [options.isAncestor] (cwd, ancestorSha, descendantSha) =>
 *   boolean | null; defaults to `gitIsAncestor`. Only hex-SHA `exclude` entries
 *   are candidates (PR refs such as `#123`/`PR-123` are skipped). `true` means
 *   the excluded fix is already contained by `baseSha` and is a problem;
 *   `null`/a throw means the ancestry could not be answered and becomes an
 *   additive warning, unless `requireAncestry` promotes it to a problem.
 * @param {boolean} [options.requireAncestry] treat an unanswerable ancestry
 *   check as a problem instead of a warning (opt-in strict mode)
 * @returns {{ok: boolean, problems: string[], warnings: string[], checked: number,
 *   sets: {screening: number, confirmation: number}}}
 */
export function auditTaskLeakage(tasks, options = {}) {
  const {
    now = Date.now(),
    requireAsOf = false,
    gitCommitTime = defaultGitCommitTime,
    isAncestor = gitIsAncestor,
    requireAncestry = false,
  } = options
  if (typeof isAncestor !== 'function') {
    throw new TypeError('auditTaskLeakage: isAncestor must be a function (cwd, ancestorSha, descendantSha) => boolean | null')
  }
  const sets = { screening: 0, confirmation: 0 }
  const problems = []
  const warnings = []
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { ok: false, problems: ['no tasks to audit'], warnings, checked: 0, sets }
  }

  const ids = new Set()
  const signatures = new Map()
  const seenBases = []
  tasks.forEach((task, index) => {
    const label = `tasks[${index}]`
    const id = task && typeof task.id === 'string' ? task.id.trim() : ''
    if (!id) {
      problems.push(`${label} has no id`)
      return
    }
    if (ids.has(id)) problems.push(`duplicate task id ${JSON.stringify(id)}`)
    ids.add(id)

    const set = task.set
    if (set !== undefined) {
      if (!TASK_SETS.includes(set)) {
        problems.push(
          `task ${JSON.stringify(id)} declares set ${JSON.stringify(set)}; use ${TASK_SETS.map((name) => JSON.stringify(name)).join(' or ')}`,
        )
      } else {
        sets[set] += 1
      }
    }

    // The same (checkout, prompt) pair in two sets means the confirmation set
    // reuses the screening tasks, so it cannot confirm anything.
    const signature = taskSignature(task)
    const seen = signatures.get(signature)
    if (seen === undefined) {
      signatures.set(signature, { id, set })
    } else if (seen.set !== undefined && set !== undefined && seen.set !== set) {
      problems.push(
        `task ${JSON.stringify(id)} repeats task ${JSON.stringify(seen.id)} in the ${set} set; the screening and confirmation sets must be disjoint`,
      )
    }

    // A shared starting commit across sets is the same leak with different
    // bookkeeping: both sets would be graded against one checkout, and a
    // selection made on it would carry over.
    const baseSha = typeof task.baseSha === 'string' ? task.baseSha.trim() : ''
    if (baseSha && set !== undefined) {
      const seenBase = seenBases.find((entry) => entry.set !== set && sameCommitRef(entry.baseSha, baseSha))
      if (seenBase !== undefined) {
        problems.push(
          `baseSha ${JSON.stringify(baseSha)} is shared by task ${JSON.stringify(seenBase.id)} (${seenBase.set}) and task ${JSON.stringify(id)} (${set}); each set needs its own checkout`,
        )
      } else {
        seenBases.push({ baseSha, id, set })
      }
    }

    if (task.asOf === undefined) {
      if (requireAsOf) {
        problems.push(
          `task ${JSON.stringify(id)} has no asOf; memory arms need the history cutoff so commits after the task started cannot leak in`,
        )
      }
    } else {
      const cutoff = Date.parse(task.asOf)
      if (!Number.isFinite(cutoff)) {
        problems.push(`task ${JSON.stringify(id)} has an unparsable asOf ${JSON.stringify(task.asOf)}`)
      } else {
        if (cutoff > now) {
          problems.push(
            `task ${JSON.stringify(id)} has an asOf in the future (${task.asOf}); a history cutoff cannot exclude commits that do not exist yet`,
          )
        }
        if (typeof task.cwd === 'string' && typeof task.baseSha === 'string' && task.baseSha.trim()) {
          const committed = gitCommitTime(task.cwd, task.baseSha)
          const committedAt = committed === null ? NaN : Date.parse(committed)
          if (Number.isFinite(committedAt) && committedAt > cutoff) {
            problems.push(
              `task ${JSON.stringify(id)} starts from ${task.baseSha}, committed ${committed}, after its asOf ${task.asOf}; the starting tree may already contain the fix`,
            )
          }
        }
      }
    }

    if (task.exclude !== undefined && !Array.isArray(task.exclude)) {
      problems.push(`task ${JSON.stringify(id)} exclude must be an array of commit or PR references`)
    } else if (Array.isArray(task.exclude) && typeof task.baseSha === 'string' && task.baseSha.trim()) {
      const base = task.baseSha.trim()
      const named = task.exclude.some((entry) => typeof entry === 'string' && sameCommitRef(base, entry))
      if (named) {
        problems.push(
          `task ${JSON.stringify(id)} starts from ${base}, which its exclude list names as the target fix; pick the pre-fix base commit`,
        )
      }
      // Naming the fix is the obvious leak; starting from a commit that already
      // DESCENDS FROM the fix is the same leak one rebase later. Ask git whether
      // each hex-SHA exclude entry is an ancestor of baseSha. PR refs/prose are
      // not commit objects, so they are skipped rather than guessed at.
      if (typeof task.cwd === 'string' && task.cwd.trim()) {
        for (const entry of task.exclude) {
          if (!isCandidateSha(entry)) continue
          const candidate = entry.trim()
          if (sameCommitRef(base, candidate)) continue // the direct rule already fired
          let verdict = null
          try {
            verdict = isAncestor(task.cwd, candidate, base)
          } catch {
            // An injected/real check can throw (broken git, bad option); that is
            // "cannot answer", not "no leak".
            verdict = null
          }
          if (verdict === true) {
            problems.push(
              `task ${JSON.stringify(id)} starts from ${base}, which already contains exclude commit ${candidate}; pick the pre-fix base commit`,
            )
          } else if (verdict !== false) {
            const detail =
              `task ${JSON.stringify(id)}: could not verify that base ${base} predates exclude commit ${candidate} ` +
              '(git ancestry unavailable); verify the base commit manually'
            if (requireAncestry === true) problems.push(detail)
            else warnings.push(detail)
          }
        }
      }
    }
  })

  return { ok: problems.length === 0, problems, warnings, checked: tasks.length, sets }
}

/**
 * @param {object[]} tasks
 * @param {object} [options] see `auditTaskLeakage`
 * @returns {object} the audit, when it passed (it may carry `warnings`)
 * @throws {Error} when any leak-prevention rule is violated; `error.audit`
 *   carries the full result for reports. Warnings never throw.
 */
export function assertNoLeakage(tasks, options) {
  const audit = auditTaskLeakage(tasks, options)
  if (!audit.ok) {
    const error = new Error(`task leakage checks failed: ${audit.problems.join('; ')}`)
    error.audit = audit
    throw error
  }
  return audit
}

/** Whether an arm uses memory (the integration injects by default). */
export function armUsesMemory(arm) {
  const env = arm && arm.env && typeof arm.env === 'object' ? arm.env : null
  if (!env) return true
  const disabled = String(env.HINDSIGHT_DISABLED ?? '').trim().toLowerCase()
  const hooksOff = String(env.HINDSIGHT_DISABLE_HOOKS ?? '').trim().toLowerCase()
  const lane = String(env.HINDSIGHT_TUNER_MEMORY_LANE ?? '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(disabled) || ['1', 'true', 'yes', 'on'].includes(hooksOff) || lane === 'off') {
    return false
  }
  return (env.HINDSIGHT_AUTO_INJECT ?? 'pages') !== 'none'
}

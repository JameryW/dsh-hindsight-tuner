/**
 * Absolute retrieval deadlines.
 *
 * Why this exists: every Hindsight read the lane performs on a turn used to
 * carry its own relative timeout. A page search could spend 7 s, then the tree
 * read another 7 s, then a recall fallback another 7 s, then a daemon wake
 * another 3 s — so a slow bank could block a user-visible turn far past the
 * budget the user configured. A relative timeout answers "how long may *this*
 * request take"; the lane needs "how long may *this turn's retrieval* take".
 *
 * `createDeadline(ms)` captures one absolute instant (`deadlineAt`) and turns
 * every follow-up request into `min(configuredTimeout, remaining())`, so the sum
 * of all sub-reads can never exceed the mode budget. It also owns the one
 * AbortSignal the HTTP client forwards to `fetch`: when the absolute instant is
 * reached, an in-flight request is cancelled instead of being allowed to finish
 * late and then be discarded.
 *
 * Design constraints:
 *   - ZERO dependencies and no I/O. Pure computation plus one timer.
 *   - The timer is `unref()`ed: a live deadline must never keep a DSH process
 *     (or a test process) alive after the turn is over. `dispose()` clears it.
 *   - `dispose()` never throws and is idempotent: it is called from `finally`
 *     blocks on the turn path, where an exception would turn a diagnostic
 *     cleanup into a failed step.
 *   - `remaining()`/`expired()`/`elapsed()` read the clock through the injected
 *     `now` hook, so the pure arithmetic is testable without sleeping.
 *   - The parent `signal` (the host's step abort signal) is composed into the
 *     deadline's signal, so a cancelled step also cancels retrieval.
 */

/** Default label used when the caller does not name the retrieval phase. */
export const DEFAULT_DEADLINE_LABEL = 'retrieval'

/**
 * Normalize a requested timeout the way `setTimeout` should receive it.
 *
 * @param {unknown} value
 * @returns {number} non-negative integer milliseconds
 */
function nonNegativeInteger(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.trunc(number)
}

/**
 * Convert a budget in milliseconds into an absolute deadline.
 *
 * @param {number} ms budget for the whole retrieval phase; <= 0 means "already
 *   expired", which lets a caller degrade to a no-op instead of a request.
 * @param {object} [options]
 * @param {string} [options.label] short tag for journals/logs, e.g. `builtin-pages`
 * @param {AbortSignal|null} [options.signal] parent signal (host step abort);
 *   when it aborts, the deadline's own signal aborts too (cause `'parent'`)
 * @param {() => number} [options.now] clock hook (tests inject a fake clock)
 * @returns {{
 *   label: string,
 *   budgetMs: number,
 *   startedAt: number,
 *   deadlineAt: number,
 *   signal: AbortSignal,
 *   remaining: () => number,
 *   elapsed: () => number,
 *   expired: () => boolean,
 *   timeoutFor: (requestedMs?: number) => number,
 *   dispose: () => void,
 *   readonly abortCause: 'deadline'|'parent'|null,
 *   readonly disposed: boolean,
 * }}
 */
export function createDeadline(ms, { label = DEFAULT_DEADLINE_LABEL, signal = null, now = Date.now } = {}) {
  const clock = typeof now === 'function' ? now : Date.now
  const startedAt = clock()
  const budgetMs = nonNegativeInteger(ms)
  const deadlineAt = startedAt + budgetMs
  const controller = new AbortController()
  const parent = signal && typeof signal.addEventListener === 'function' ? signal : null
  let abortCause = null
  let disposed = false
  let timer = null

  const onDeadline = () => {
    timer = null
    if (disposed || controller.signal.aborted) return
    abortCause = 'deadline'
    controller.abort()
  }
  const onParentAbort = () => {
    if (disposed || controller.signal.aborted) return
    abortCause = 'parent'
    controller.abort()
  }

  if (parent) {
    if (parent.aborted) {
      abortCause = 'parent'
      controller.abort()
    } else {
      // `{ once: true }` also keeps a long-lived host signal from retaining this
      // deadline after the turn; dispose() removes it early when it can.
      parent.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  if (budgetMs <= 0) {
    // An empty budget is already over: abort synchronously so the HTTP client's
    // entry check returns the normalized deadline failure without a socket.
    if (!controller.signal.aborted) {
      abortCause = abortCause ?? 'deadline'
      controller.abort()
    }
  } else if (!controller.signal.aborted) {
    timer = setTimeout(onDeadline, budgetMs)
    // A pending retrieval must not be the reason a process stays alive.
    timer.unref?.()
  }

  const remaining = () => Math.max(0, deadlineAt - clock())
  const elapsed = () => Math.max(0, clock() - startedAt)
  const expired = () => clock() >= deadlineAt

  return {
    label: typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_DEADLINE_LABEL,
    budgetMs,
    startedAt,
    deadlineAt,
    signal: controller.signal,
    remaining,
    elapsed,
    expired,
    /**
     * The per-request timeout a follow-up read may use.
     *
     * `undefined`/non-finite means "use everything that is left" (the caller
     * has no own ceiling); `0` or a negative value means "no time at all".
     * The result is always `min(requested, remaining)` clamped to >= 0.
     *
     * @param {number} [requestedMs]
     * @returns {number}
     */
    timeoutFor(requestedMs) {
      const left = remaining()
      const requested = Number(requestedMs)
      if (requestedMs === undefined || requestedMs === null || !Number.isFinite(requested)) return left
      return Math.max(0, Math.min(Math.max(0, Math.trunc(requested)), left))
    },
    /**
     * Release the timer and the parent-signal listener. Idempotent and never
     * throws: it runs from turn-path `finally` blocks where a throw would break
     * an otherwise successful step. Disposing deliberately does NOT abort an
     * in-flight request — callers dispose after their awaits; aborting here
     * would turn a late-but-finished read into a spurious failure.
     */
    dispose() {
      if (disposed) return
      disposed = true
      try {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      } catch {
        // clearTimeout cannot fail in practice; the contract says never throw.
      }
      try {
        parent?.removeEventListener?.('abort', onParentAbort)
      } catch {
        // A hostile/foreign signal implementation must not break cleanup.
      }
    },
    get abortCause() {
      return abortCause
    },
    get disposed() {
      return disposed
    },
  }
}

/**
 * Local-only network policy for the Hindsight engine.
 *
 * This checkout is intentionally cloud-free: no code path may open an HTTP
 * request to a remote Hindsight API. All runtime traffic must target a loopback
 * address (`localhost`, `127.0.0.0/8`, or `::1`), where the local
 * `hindsight-embed` daemon listens. The guard lives below every caller so a
 * hand-edited config or an unexpected environment override cannot bypass it.
 */

export const LOCAL_ONLY_ERROR = 'cloud API access is disabled by local-only policy'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** Whether one URL points at a loopback HTTP(S) endpoint. */
export function isLoopbackUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl))
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  if (LOOPBACK_HOSTS.has(host)) return true
  // The full 127.0.0.0/8 block is loopback, not just 127.0.0.1.
  return /^127(?:\.\d{1,3}){3}$/.test(host)
}

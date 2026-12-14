/**
 * Classification of Web Manager disconnects into recoverable background-reconnect
 * events vs. terminal server-pushed offline / explicit auth/share revocations.
 */

export type TerminalDisconnectReason =
  | 'auth-required'
  | 'auth-revoked'
  | 'account-disabled'
  | 'logged-out'
  | 'share-revoked'
  | 'share-expired'
  | 'share-forbidden'
  | 'forced-offline'

export type DisconnectClassification =
  | { readonly kind: 'recoverable' }
  | { readonly kind: 'terminal'; readonly reason: TerminalDisconnectReason }

export const RECONNECT_BACKOFF_SCHEDULE_MS: readonly number[] = [
  1_000,
  2_000,
  4_000,
  8_000,
  15_000,
]

const TERMINAL_HTTP_ERROR_MAP: Readonly<Record<string, TerminalDisconnectReason>> = {
  AUTH_REQUIRED: 'auth-required',
  AUTH_REVOKED: 'auth-revoked',
  SESSION_REVOKED: 'auth-revoked',
  ACCOUNT_DISABLED: 'account-disabled',
  LOGGED_OUT: 'logged-out',
  SHARE_REVOKED: 'share-revoked',
  SHARE_EXPIRED: 'share-expired',
  SHARE_FORBIDDEN: 'share-forbidden',
  TERMINATED_BY_SERVER: 'forced-offline',
  FORCED_OFFLINE: 'forced-offline',
}

/**
 * Extract an optional `{ error: string }` code from a JSON response body without throwing.
 */
export async function readHttpErrorCode(response: Response): Promise<string | undefined> {
  try {
    const text = await response.clone().text()
    if (!text || text.length > 4096) return undefined
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const code = (parsed as Record<string, unknown>).error
      if (typeof code === 'string' && code.length > 0 && code.length <= 128) return code
    }
  } catch {
    // Non-JSON or unreadable response body (e.g. proxy HTML 502/503 page) is treated as recoverable.
  }
  return undefined
}

/**
 * Classify an HTTP response status + optional JSON error code from an active
 * renderer/session endpoint.
 *
 * Notice that a bare `401 { error: 'UNAUTHORIZED' }` on `/api/renderer/*` is
 * classified as **recoverable** because after a backend restart the old per-tab
 * in-memory renderer session is unknown while the persistent `cordisx_auth_session`
 * cookie or loopback direct session is still valid. Only explicit server-pushed
 * revocation codes (or `410` / `403 SHARE_FORBIDDEN`) are immediately terminal;
 * if the persistent auth cookie itself is rejected during reconnect on `/api/session`,
 * the reconnect loop classifies that as terminal (`auth-required`).
 */
export function classifyHttpDisconnect(status: number, errorCode?: string): DisconnectClassification {
  const normalized = typeof errorCode === 'string' ? errorCode.trim().toUpperCase() : undefined
  if (normalized && Object.hasOwn(TERMINAL_HTTP_ERROR_MAP, normalized)) {
    return { kind: 'terminal', reason: TERMINAL_HTTP_ERROR_MAP[normalized]! }
  }
  if (status === 410) {
    return { kind: 'terminal', reason: 'share-revoked' }
  }
  if (status === 403 && normalized === 'DIRECT_SESSION_FORBIDDEN') {
    return { kind: 'terminal', reason: 'auth-required' }
  }
  return { kind: 'recoverable' }
}

/**
 * Classify a WebSocket close code + reason from `/api/renderer/stream`.
 *
 * - `4401`: explicit auth revocation (`auth-revoked` / `account-disabled` / `logged-out`)
 * - `4410`: explicit share revocation/expiry (`share-revoked` / `share-expired`)
 * - `4403`: explicit server-pushed forced offline (`terminated-by-server` / `forced-offline`)
 * - `1001` (`server-shutdown`), `1006` (abnormal closure), `4001` (generic session retirement): recoverable
 */
export function classifyWsClose(code: number, reason?: string): DisconnectClassification {
  const normalized = typeof reason === 'string' ? reason.trim().toLowerCase() : ''
  if (code === 4410 || normalized === 'share-revoked' || normalized === 'share-expired') {
    return { kind: 'terminal', reason: normalized === 'share-expired' ? 'share-expired' : 'share-revoked' }
  }
  if (
    code === 4401 || normalized === 'auth-revoked' || normalized === 'account-disabled' || normalized === 'logged-out'
  ) {
    if (normalized === 'account-disabled') return { kind: 'terminal', reason: 'account-disabled' }
    if (normalized === 'logged-out') return { kind: 'terminal', reason: 'logged-out' }
    return { kind: 'terminal', reason: 'auth-revoked' }
  }
  if (code === 4403 || normalized === 'terminated-by-server' || normalized === 'forced-offline') {
    return { kind: 'terminal', reason: 'forced-offline' }
  }
  return { kind: 'recoverable' }
}

/**
 * Compute the next exponential backoff delay in ms (`1s -> 2s -> 4s -> 8s -> 15s`)
 * with ±20% jitter so reconnecting tabs do not thundering-herd a restarting server.
 */
export function computeReconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const index = Math.max(0, Math.min(Math.floor(attempt), RECONNECT_BACKOFF_SCHEDULE_MS.length - 1))
  const base = RECONNECT_BACKOFF_SCHEDULE_MS[index]!
  const factor = 0.8 + Math.max(0, Math.min(1, random())) * 0.4
  return Math.max(250, Math.round(base * factor))
}

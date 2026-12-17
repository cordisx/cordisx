import type { PublicBrowserSessionSummary } from './types.js'

export interface DevToolsDeclineRecord {
  readonly failedAt: number
  readonly reason: string
}

export interface PooledSessionHandle {
  readonly sessionId: string
  readonly wsUrl: string
  readonly status: 'connecting' | 'connected' | 'closed' | 'error'
  readonly isConnected: () => boolean
  readonly toSummary: () => PublicBrowserSessionSummary
}

export interface AcquirePooledSessionInput<TSession extends PooledSessionHandle> {
  readonly wsUrl: string
  readonly isDevToolsActivePort: boolean
  readonly passive?: boolean | undefined
  readonly forceRetry?: boolean | undefined
  readonly connect: () => Promise<TSession>
}

export const DEFAULT_DEVTOOLS_DECLINE_COOLDOWN_MS = 60_000

function makeDeclinedError(): Error & { code: string; status: number } {
  const err = new Error(
    'Chrome remote debugging connection was declined or timed out. Click Connect/Retry to try again.',
  ) as Error & { code: string; status: number }
  err.code = 'CDP_APPROVAL_DECLINED'
  err.status = 409
  return err
}

/**
 * Coordinates persistent browser-level CDP connections per `wsUrl` so Chrome 144+
 * `DevToolsActivePort` endpoints never receive concurrent or repeated WebSocket
 * handshakes (which would otherwise trigger endless "Allow remote debugging?" dialogs):
 *
 * 1. Reuses an already-connected persistent browser-level session for the same `wsUrl`.
 * 2. Deduplicates concurrent connection attempts via a single-flight `inFlightConnects` promise.
 * 3. Records failed/rejected/timed-out `DevToolsActivePort` handshakes in a declined cooldown map
 *    so subsequent passive polls or automatic retries fail fast (`409 CDP_APPROVAL_DECLINED`)
 *    without re-dialing Chrome until an explicit user retry (`forceRetry: true`).
 */
export class CdpConnectionPool<TSession extends PooledSessionHandle> {
  private readonly cooldownMs: number
  private readonly now: () => number
  private readonly sessionsByWsUrl = new Map<string, TSession>()
  private readonly inFlightConnects = new Map<string, Promise<TSession>>()
  private readonly declinedEndpoints = new Map<string, DevToolsDeclineRecord>()

  constructor(options: {
    readonly cooldownMs?: number | undefined
    readonly now?: (() => number) | undefined
  } = {}) {
    this.cooldownMs = options.cooldownMs ?? DEFAULT_DEVTOOLS_DECLINE_COOLDOWN_MS
    this.now = options.now ?? Date.now
  }

  getConnectedSession(wsUrl: string): TSession | undefined {
    const existing = this.sessionsByWsUrl.get(wsUrl)
    if (!existing) return undefined
    if (existing.status === 'connected' && existing.isConnected()) {
      return existing
    }
    this.sessionsByWsUrl.delete(wsUrl)
    return undefined
  }

  getConnectedWsUrls(): ReadonlySet<string> {
    const urls = new Set<string>()
    for (const [wsUrl, session] of this.sessionsByWsUrl.entries()) {
      if (session.status === 'connected' && session.isConnected()) {
        urls.add(wsUrl)
      } else {
        this.sessionsByWsUrl.delete(wsUrl)
      }
    }
    return urls
  }

  getDeclineState(wsUrl: string): DevToolsDeclineRecord | undefined {
    return this.declinedEndpoints.get(wsUrl)
  }

  releaseSession(wsUrl: string, sessionId: string): void {
    const existing = this.sessionsByWsUrl.get(wsUrl)
    if (existing && existing.sessionId === sessionId) {
      this.sessionsByWsUrl.delete(wsUrl)
    }
  }

  clear(): void {
    this.sessionsByWsUrl.clear()
    this.inFlightConnects.clear()
    this.declinedEndpoints.clear()
  }

  async acquire(input: AcquirePooledSessionInput<TSession>): Promise<{
    readonly session: TSession
    readonly reused: boolean
  }> {
    const { wsUrl, isDevToolsActivePort, passive = false, forceRetry = false, connect } = input

    const existing = this.getConnectedSession(wsUrl)
    if (existing) {
      return { session: existing, reused: true }
    }

    const inFlight = this.inFlightConnects.get(wsUrl)
    if (inFlight) {
      const session = await inFlight
      return { session, reused: true }
    }

    if (isDevToolsActivePort) {
      const declined = this.declinedEndpoints.get(wsUrl)
      if (declined) {
        const elapsed = this.now() - declined.failedAt
        const inCooldown = elapsed < this.cooldownMs
        if (passive || (inCooldown && !forceRetry)) {
          throw makeDeclinedError()
        }
        if (forceRetry || !inCooldown) {
          this.declinedEndpoints.delete(wsUrl)
        }
      }
    }

    const connectPromise = (async () => {
      try {
        const session = await connect()
        if (isDevToolsActivePort) {
          this.declinedEndpoints.delete(wsUrl)
        }
        this.sessionsByWsUrl.set(wsUrl, session)
        return session
      } catch (err) {
        if (isDevToolsActivePort) {
          this.declinedEndpoints.set(wsUrl, {
            failedAt: this.now(),
            reason: err instanceof Error ? err.message : 'CDP handshake failed',
          })
        }
        throw err
      }
    })()

    this.inFlightConnects.set(wsUrl, connectPromise)
    try {
      const session = await connectPromise
      return { session, reused: false }
    } finally {
      if (this.inFlightConnects.get(wsUrl) === connectPromise) {
        this.inFlightConnects.delete(wsUrl)
      }
    }
  }
}

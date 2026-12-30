import type { MeshEndpoint, MeshHttpMethod } from './protocol-v1.js'

export const DEFAULT_HAPPY_EYEBALLS_STAGGER_MS = 180
export const DEFAULT_PREFERRED_ENDPOINT_TTL_MS = 5 * 60_000
export const DEFAULT_PRIORITY_UPGRADE_INTERVAL_MS = 60_000

export interface EndpointCandidate {
  readonly url: string
  readonly priority: number
}

export interface PreferredEndpointEntry {
  readonly url: string
  readonly rttMs: number
  readonly priority: number
  readonly expiresAt: number
}

export interface HappyEyeballsSuccess<T> {
  readonly ok: true
  readonly baseUrl: string
  readonly priority: number
  readonly rttMs: number
  readonly value: T
  readonly controller: AbortController
  /** Idempotently untracks the winning request controller once its body/stream finishes. */
  release(): void
}

export interface HappyEyeballsFailure {
  readonly ok: false
  readonly error: unknown
}

export type HappyEyeballsResult<T> = HappyEyeballsSuccess<T> | HappyEyeballsFailure

export interface HappyEyeballsDialOptions<T> {
  readonly candidates: readonly EndpointCandidate[]
  readonly preferred?: PreferredEndpointEntry
  readonly staggerMs?: number
  readonly totalTimeoutMs: number
  /** Optional cap for the initial attempt against a cached preferred endpoint when fallbacks exist. */
  readonly preferredTimeoutMs?: number
  readonly now?: () => number
  readonly trackController?: (controller: AbortController) => () => void
  /** Register a synchronous cancel callback invoked when the peer is dropped or client closes. */
  readonly registerCancel?: (cancel: () => void) => () => void
  readonly onPreferredInvalidated?: (url: string) => void
  readonly onDiscardValue?: (value: T) => void
  readonly isAborted?: () => boolean
  readonly dial: (candidate: EndpointCandidate, signal: AbortSignal) => Promise<T>
}

const IDEMPOTENT_POST_PATHS = new Set([
  '/mesh/v1/gossip/heartbeat',
  '/mesh/v1/tasks/list',
  '/mesh/v1/tasks/read',
  '/mesh/v1/workspaces/git-meta',
])

/**
 * Normalize, priority-sort (ascending), and deduplicate HTTP/HTTPS endpoints,
 * retaining the lowest priority number for each unique URL.
 */
export function selectOrderedEndpointCandidates(endpoints: readonly MeshEndpoint[]): readonly EndpointCandidate[] {
  const bestByUrl = new Map<string, number>()
  for (const ep of endpoints) {
    if (!ep.url.startsWith('http://') && !ep.url.startsWith('https://')) continue
    const normalized = ep.url.replace(/\/+$/u, '')
    const prev = bestByUrl.get(normalized)
    if (prev === undefined || ep.priority < prev) {
      bestByUrl.set(normalized, ep.priority)
    }
  }
  return [...bestByUrl.entries()]
    .map(([url, priority]) => ({ url, priority }))
    .sort((a, b) => a.priority - b.priority)
}

/**
 * Returns true when an HTTP method + path is guaranteed safe to race across multiple
 * peer endpoints simultaneously without risking duplicate side effects.
 * Unknown POST/PUT/PATCH/DELETE paths are treated as non-idempotent (mutating).
 */
export function isIdempotentMeshRequest(method: MeshHttpMethod, pathAndQuery: string): boolean {
  if (method === 'GET' || method === 'HEAD') return true
  if (method !== 'POST') return false
  const queryIdx = pathAndQuery.indexOf('?')
  const pathname = queryIdx === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIdx)
  return IDEMPOTENT_POST_PATHS.has(pathname)
}

function makeAbortError(message: string): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function raceCandidatesHappyEyeballs<T>(input: {
  readonly candidates: readonly EndpointCandidate[]
  readonly staggerMs: number
  readonly deadline: number
  readonly now: () => number
  readonly trackController: (controller: AbortController) => () => void
  readonly registerCancel: (cancel: () => void) => () => void
  readonly onDiscardValue?: (value: T) => void
  readonly isAborted: () => boolean
  readonly dial: (candidate: EndpointCandidate, signal: AbortSignal) => Promise<T>
}): Promise<HappyEyeballsResult<T>> {
  const { candidates, staggerMs, deadline, now, trackController, registerCancel, onDiscardValue, isAborted, dial } =
    input
  if (candidates.length === 0) {
    return Promise.resolve({ ok: false, error: new Error('No reachable HTTP endpoint') })
  }
  if (isAborted()) {
    return Promise.resolve({ ok: false, error: makeAbortError('Request aborted') })
  }

  return new Promise<HappyEyeballsResult<T>>(resolve => {
    let settled = false
    let nextIdx = 0
    let failedCount = 0
    let lastError: unknown = new Error('Peer unreachable')
    const inFlight = new Map<number, AbortController>()
    const untrackFns = new Map<number, () => void>()
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let unregisterCancel: () => void = () => {}

    const clearPendingStaggerTimers = () => {
      for (const timer of pendingTimers) {
        clearTimeout(timer)
      }
      pendingTimers.clear()
    }

    const cleanup = (winningIdx?: number) => {
      unregisterCancel()
      unregisterCancel = () => {}
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer)
        deadlineTimer = undefined
      }
      clearPendingStaggerTimers()
      for (const [idx, controller] of [...inFlight.entries()]) {
        if (idx === winningIdx) continue
        inFlight.delete(idx)
        const untrack = untrackFns.get(idx)
        untrackFns.delete(idx)
        controller.abort()
        untrack?.()
      }
    }

    const finishFailure = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ ok: false, error })
    }

    const cancelAll = () => {
      finishFailure(makeAbortError('Request aborted'))
    }
    unregisterCancel = registerCancel(cancelAll)

    const remainingTotalMs = Math.max(1, deadline - now())
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined
      finishFailure(lastError ?? new Error('Endpoint dial timed out'))
    }, remainingTotalMs)
    deadlineTimer.unref?.()

    const scheduleStagger = () => {
      if (settled || nextIdx >= candidates.length || isAborted()) return
      const remaining = deadline - now()
      if (remaining <= 0) return
      const delay = Math.min(staggerMs, remaining)
      const timer = setTimeout(() => {
        pendingTimers.delete(timer)
        if (!settled && !isAborted()) {
          launchNext()
        }
      }, delay)
      timer.unref?.()
      pendingTimers.add(timer)
    }

    const launchNext = () => {
      if (settled || nextIdx >= candidates.length || isAborted()) return
      if (now() >= deadline) {
        if (inFlight.size === 0) finishFailure(lastError)
        return
      }
      const idx = nextIdx
      nextIdx += 1
      const candidate = candidates[idx]!
      const controller = new AbortController()
      const untrack = trackController(controller)
      inFlight.set(idx, controller)
      untrackFns.set(idx, untrack)
      const startedAt = now()

      if (nextIdx < candidates.length) {
        scheduleStagger()
      }

      let attempt: Promise<T>
      try {
        attempt = Promise.resolve(dial(candidate, controller.signal))
      } catch (error) {
        attempt = Promise.reject(error)
      }

      attempt.then(
        value => {
          if (settled) {
            inFlight.delete(idx)
            const lateUntrack = untrackFns.get(idx)
            untrackFns.delete(idx)
            controller.abort()
            lateUntrack?.()
            try {
              onDiscardValue?.(value)
            } catch {
              // Best-effort cleanup of late losing response.
            }
            return
          }
          settled = true
          const rttMs = Math.max(0, now() - startedAt)
          cleanup(idx)
          const winnerUntrack = untrackFns.get(idx) ?? (() => {})
          inFlight.delete(idx)
          untrackFns.delete(idx)
          let released = false
          resolve({
            ok: true,
            baseUrl: candidate.url,
            priority: candidate.priority,
            rttMs,
            value,
            controller,
            release() {
              if (released) return
              released = true
              winnerUntrack()
            },
          })
        },
        error => {
          inFlight.delete(idx)
          const failUntrack = untrackFns.get(idx)
          untrackFns.delete(idx)
          failUntrack?.()
          if (settled) return
          lastError = error
          failedCount += 1
          if (isAborted()) {
            finishFailure(error)
            return
          }
          if (failedCount >= candidates.length) {
            finishFailure(lastError)
            return
          }
          if (nextIdx < candidates.length && now() < deadline) {
            // Fast failure (e.g. ECONNREFUSED): immediately advance without waiting out staggerMs.
            clearPendingStaggerTimers()
            launchNext()
          } else if (inFlight.size === 0) {
            finishFailure(lastError)
          }
        },
      )
    }

    launchNext()
  })
}

/**
 * Happy Eyeballs staggered parallel endpoint dialer.
 *
 * - When a fresh preferred endpoint exists among `candidates`, tries it first.
 *   On transport failure (while not externally aborted), clears it via `onPreferredInvalidated`
 *   and immediately falls back to a staggered Happy Eyeballs race across the remaining candidates.
 * - Otherwise launches candidate 0 immediately and staggers subsequent candidates by `staggerMs`
 *   (advancing immediately on fast failure). The first resolved attempt wins; all losing
 *   in-flight `AbortController`s and pending stagger timers are immediately aborted/cleared.
 */
export async function dialEndpointsHappyEyeballs<T>(
  options: HappyEyeballsDialOptions<T>,
): Promise<HappyEyeballsResult<T>> {
  const now = options.now ?? Date.now
  const staggerMs = Math.max(1, options.staggerMs ?? DEFAULT_HAPPY_EYEBALLS_STAGGER_MS)
  const trackController = options.trackController ?? (() => () => {})
  const registerCancel = options.registerCancel ?? (() => () => {})
  const isAborted = options.isAborted ?? (() => false)

  if (options.candidates.length === 0) {
    return { ok: false, error: new Error('No reachable HTTP endpoint') }
  }
  if (isAborted()) {
    return { ok: false, error: makeAbortError('Request aborted') }
  }

  const deadline = now() + Math.max(1, options.totalTimeoutMs)
  const preferred = options.preferred
  const preferredCandidate = preferred && preferred.expiresAt > now()
    ? options.candidates.find(c => c.url === preferred.url)
    : undefined

  if (preferredCandidate) {
    const remainingCandidates = options.candidates.filter(c => c.url !== preferredCandidate.url)
    const remainingBudgetMs = Math.max(1, deadline - now())
    const attemptTimeoutMs = remainingCandidates.length > 0 && options.preferredTimeoutMs !== undefined
      ? Math.min(remainingBudgetMs, Math.max(1, options.preferredTimeoutMs))
      : remainingBudgetMs

    const controller = new AbortController()
    const untrack = trackController(controller)
    let cancelled = false
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs)
    timer.unref?.()
    const unregisterCancel = registerCancel(() => {
      cancelled = true
      clearTimeout(timer)
      controller.abort()
    })
    const startedAt = now()
    try {
      const value = await options.dial(preferredCandidate, controller.signal)
      clearTimeout(timer)
      unregisterCancel()
      const rttMs = Math.max(0, now() - startedAt)
      let released = false
      return {
        ok: true,
        baseUrl: preferredCandidate.url,
        priority: preferredCandidate.priority,
        rttMs,
        value,
        controller,
        release() {
          if (released) return
          released = true
          untrack()
        },
      }
    } catch (error) {
      clearTimeout(timer)
      unregisterCancel()
      untrack()
      if (cancelled || isAborted()) {
        return { ok: false, error }
      }
      options.onPreferredInvalidated?.(preferredCandidate.url)
      if (remainingCandidates.length === 0 || now() >= deadline) {
        return { ok: false, error }
      }
      return await raceCandidatesHappyEyeballs({
        candidates: remainingCandidates,
        staggerMs,
        deadline,
        now,
        trackController,
        registerCancel,
        ...(options.onDiscardValue ? { onDiscardValue: options.onDiscardValue } : {}),
        isAborted,
        dial: options.dial,
      })
    }
  }

  return await raceCandidatesHappyEyeballs({
    candidates: options.candidates,
    staggerMs,
    deadline,
    now,
    trackController,
    registerCancel,
    ...(options.onDiscardValue ? { onDiscardValue: options.onDiscardValue } : {}),
    isAborted,
    dial: options.dial,
  })
}

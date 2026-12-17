import { useCallback, useEffect, useRef, useState } from 'react'
import type { CdpTargetInfo, PublicBrowserSessionSummary, PublicOpenBrowserWindow } from '../types.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'

const MAX_LAZY_FAVICON_TARGETS = 12
const FAVICON_FETCH_CONCURRENCY = 3

export function extractTabHttpOrigin(raw?: string): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

export interface UseBrowserTabFaviconsOptions {
  readonly api: BrowserCdpApiClient
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly targets: readonly CdpTargetInfo[]
  readonly openWindows: readonly PublicOpenBrowserWindow[]
}

/**
 * Deduplicated in-pane favicon cache & lazy loader for ALL open tabs in `BrowserPagesSidebar`:
 * - Seeds immediately from backend-cached `target.faviconDataUrl` and `openWindows` (0ms hit)
 * - Immediately shares any resolved favicon across sibling tabs with the same `http(s)` origin (0ms hit)
 * - Lazily fetches `api.getFavicon(sessionId, targetId)` for non-active tabs missing a favicon
 *   with bounded concurrency (3) and cap (12) plus `attemptedRef` guard so misses NEVER retry.
 */
export function useBrowserTabFavicons({
  api,
  session,
  targets,
  openWindows,
}: UseBrowserTabFaviconsOptions) {
  const [faviconByTarget, setFaviconByTarget] = useState<Readonly<Record<string, string>>>({})
  const [faviconByOrigin, setFaviconByOrigin] = useState<Readonly<Record<string, string>>>({})
  const targetCacheRef = useRef<Record<string, string>>({})
  const originCacheRef = useRef<Record<string, string>>({})
  const attemptedRef = useRef<Set<string>>(new Set())
  const inFlightOriginsRef = useRef<Set<string>>(new Set())

  const storeFavicon = useCallback((targetKey: string | undefined, url: string | undefined, dataUrl: string) => {
    const origin = extractTabHttpOrigin(url)
    let targetChanged = false
    let originChanged = false

    if (targetKey && targetCacheRef.current[targetKey] !== dataUrl) {
      targetCacheRef.current = { ...targetCacheRef.current, [targetKey]: dataUrl }
      targetChanged = true
    }
    if (origin && originCacheRef.current[origin] !== dataUrl) {
      originCacheRef.current = { ...originCacheRef.current, [origin]: dataUrl }
      originChanged = true
    }
    if (targetChanged) setFaviconByTarget(targetCacheRef.current)
    if (originChanged) setFaviconByOrigin(originCacheRef.current)
  }, [])

  // Seed cache immediately from `openWindows` and backend-returned `target.faviconDataUrl`
  useEffect(() => {
    for (const win of openWindows) {
      if (!win.faviconDataUrl) continue
      const key = win.sessionId && win.targetId ? `${win.sessionId}:${win.targetId}` : undefined
      storeFavicon(key, win.url, win.faviconDataUrl)
    }
  }, [openWindows, storeFavicon])

  useEffect(() => {
    if (!session) return
    for (const target of targets) {
      if (!target.faviconDataUrl) continue
      storeFavicon(`${session.sessionId}:${target.targetId}`, target.url, target.faviconDataUrl)
    }
  }, [session, storeFavicon, targets])

  // Fetch active tab favicon immediately when active target/url changes
  useEffect(() => {
    if (!session || !api.getFavicon) return
    const targetId = session.activeTargetId
    const activeUrl = session.activeUrl
    const targetKey = targetId ? `${session.sessionId}:${targetId}` : `${session.sessionId}:active`
    const attemptKey = `${targetKey}|${activeUrl ?? ''}`
    if (targetCacheRef.current[targetKey] && attemptedRef.current.has(attemptKey)) return

    let active = true
    const activeOrigin = extractTabHttpOrigin(activeUrl)
    if (activeOrigin) inFlightOriginsRef.current.add(activeOrigin)
    attemptedRef.current.add(attemptKey)
    void api
      .getFavicon(session.sessionId, targetId)
      .then(res => {
        if (!active || !res?.faviconDataUrl) return
        storeFavicon(targetKey, res.sourceUrl ?? activeUrl, res.faviconDataUrl)
      })
      .catch(() => {})
      .finally(() => {
        if (activeOrigin) inFlightOriginsRef.current.delete(activeOrigin)
      })
    return () => {
      active = false
    }
  }, [api, session?.activeTargetId, session?.activeUrl, session?.sessionId, storeFavicon])

  // Lazily fetch favicons for all other open page tabs missing a cached target/origin favicon
  useEffect(() => {
    if (!session || !api.getFavicon || targets.length === 0) return
    const pending: CdpTargetInfo[] = []
    const seenOriginsInQueue = new Set<string>(inFlightOriginsRef.current)

    for (const target of targets) {
      if (target.type !== 'page') continue
      if (pending.length >= MAX_LAZY_FAVICON_TARGETS) break
      const origin = extractTabHttpOrigin(target.url)
      if (!origin) continue
      const targetKey = `${session.sessionId}:${target.targetId}`
      if (target.faviconDataUrl || targetCacheRef.current[targetKey] || originCacheRef.current[origin]) continue
      const attemptKey = `${targetKey}|${target.url}`
      if (attemptedRef.current.has(attemptKey)) continue
      // Deduplicate concurrent fetches for the same origin; once the first resolves, siblings get a 0ms hit.
      if (seenOriginsInQueue.has(origin)) continue
      seenOriginsInQueue.add(origin)
      inFlightOriginsRef.current.add(origin)
      attemptedRef.current.add(attemptKey)
      pending.push(target)
    }

    if (pending.length === 0) return

    let cancelled = false
    let cursor = 0
    const workerCount = Math.min(FAVICON_FETCH_CONCURRENCY, pending.length)

    const runWorker = async () => {
      while (!cancelled) {
        const nextIndex = cursor++
        const target = pending[nextIndex]
        if (!target) return
        const origin = extractTabHttpOrigin(target.url)
        if (origin && originCacheRef.current[origin]) {
          inFlightOriginsRef.current.delete(origin)
          continue
        }
        try {
          const res = await api.getFavicon!(session.sessionId, target.targetId)
          if (!cancelled && res?.faviconDataUrl) {
            storeFavicon(`${session.sessionId}:${target.targetId}`, res.sourceUrl ?? target.url, res.faviconDataUrl)
          }
        } catch {
          // Attempt is already recorded in `attemptedRef`; never retry on miss.
        } finally {
          if (origin) inFlightOriginsRef.current.delete(origin)
        }
      }
    }

    for (let i = 0; i < workerCount; i += 1) {
      void runWorker()
    }

    return () => {
      cancelled = true
      for (const target of pending) {
        const origin = extractTabHttpOrigin(target.url)
        if (origin) inFlightOriginsRef.current.delete(origin)
      }
    }
  }, [api, faviconByOrigin, session, storeFavicon, targets])

  const resolveTabFavicon = useCallback(
    (input: {
      readonly sessionId?: string | undefined
      readonly targetId?: string | undefined
      readonly url?: string | undefined
      readonly directFavicon?: string | undefined
    }): string | undefined => {
      if (input.directFavicon) return input.directFavicon
      if (input.sessionId && input.targetId) {
        const byTarget = faviconByTarget[`${input.sessionId}:${input.targetId}`]
        if (byTarget) return byTarget
      }
      const origin = extractTabHttpOrigin(input.url)
      if (origin && faviconByOrigin[origin]) {
        return faviconByOrigin[origin]
      }
      return undefined
    },
    [faviconByOrigin, faviconByTarget],
  )

  const activeFaviconDataUrl = session
    ? resolveTabFavicon({
      sessionId: session.sessionId,
      targetId: session.activeTargetId,
      url: session.activeUrl,
      directFavicon: targets.find(t => t.targetId === session.activeTargetId)?.faviconDataUrl,
    })
    : undefined

  return {
    activeFaviconDataUrl,
    faviconByTarget,
    faviconByOrigin,
    resolveTabFavicon,
  }
}

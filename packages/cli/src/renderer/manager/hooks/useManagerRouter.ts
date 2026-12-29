import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type ManagerRoute, normalizeManagerHistory, normalizeManagerRoute, primaryFor } from '../model/routes.js'
import { readStandaloneManagerRoute, writeStandaloneManagerRoute } from '../model/standalone-route-storage.js'

import type { ManagerSnapshot } from '../../manager.js'
import type { PrincipalWindow } from '../../../independent-manager/standalone-session-principal.js'
import { managerAddress, readManagerAddress } from '../model/browser-route.js'

const browserAddress = (browser: Window) => browser.location.pathname + browser.location.search

const PLAYGROUND_ROUTE_KEY = 'cordisx.playground.manager.history.v1'

function initialHistory(storage?: Storage, standaloneStorage?: Storage): readonly ManagerRoute[] {
  if (standaloneStorage !== undefined) {
    const restored = readStandaloneManagerRoute(standaloneStorage) ?? { kind: 'primary', page: 'about' }
    if (
      restored.kind === 'primary'
      || restored.kind === 'appearance'
      || restored.kind === 'shortcuts'
      || restored.kind === 'chat-execution'
      || restored.kind === 'pane-observability'
      || restored.kind === 'accounts'
      || restored.kind === 'model-usage'
      || restored.kind === 'auth-providers'
      || restored.kind === 'api-keys'
      || restored.kind === 'web-access'
      || restored.kind === 'share-links'
      || restored.kind === 'notification-rules'
    ) {
      return [restored]
    }
    if (restored.kind === 'model-usage-pricing') {
      return [{ kind: 'model-usage' }, restored]
    }
    return [{ kind: 'primary', page: primaryFor(restored) }, restored]
  }
  if (storage === undefined) return [{ kind: 'primary', page: 'about' }]
  try {
    const value = JSON.parse(storage.getItem(PLAYGROUND_ROUTE_KEY) ?? 'null')
    return Array.isArray(value) && value.length > 0
      ? normalizeManagerHistory(value as readonly ManagerRoute[])
      : [{ kind: 'primary', page: 'about' }]
  } catch {
    return [{ kind: 'primary', page: 'about' }]
  }
}

export function useManagerRouter(
  storage?: Storage,
  standaloneStorage?: Storage,
  browser?: Window,
  snapshot?: ManagerSnapshot,
) {
  const currentSnapshot = useRef(snapshot)
  currentSnapshot.current = snapshot
  const [history, setHistory] = useState<readonly ManagerRoute[]>(() => {
    const located = browser && readManagerAddress(browserAddress(browser))
    return located ? [located] : initialHistory(storage, standaloneStorage)
  })
  const entries = useRef(history)
  const route = history.at(-1) ?? { kind: 'primary' as const, page: 'about' as const }
  const commit = useCallback((next: readonly ManagerRoute[]) => {
    entries.current = next
    setHistory(next)
  }, [])
  const address = useCallback((next: ManagerRoute) => {
    const snapshot = currentSnapshot.current
    if (!browser || !snapshot) return undefined
    const path = managerAddress(next, snapshot)
    return path ? browser.location.origin + path : undefined
  }, [browser])
  const isGuestReadOnly = (browser as PrincipalWindow | undefined)?.__cordisxSessionPrincipalV1?.mode
    === 'guest-readonly'
  const write = useCallback((next: ManagerRoute, replace: boolean) => {
    if (!browser || isGuestReadOnly) return next
    if (
      next.kind === 'manager-content' && next.sourceKey !== undefined
      && JSON.stringify(readManagerAddress(browserAddress(browser))) === JSON.stringify(next)
    ) return next
    const href = address(next)
    // Permission reviews and source-edit inputs have no shareable locator.
    const url = href ? href.slice(browser.location.origin.length) : '/manager/unavailable'
    if (browserAddress(browser) !== url || !browser.history.state?.cordisxManager) {
      const effectiveReplace = replace || next.kind === 'guest-share'
      const depth = browser.history.state?.cordisxManager?.depth
      const state = {
        cordisxManager: { depth: (Number.isSafeInteger(depth) ? depth : 0) + (effectiveReplace ? 0 : 1) },
      }
      const nextUrl = browserAddress(browser) === url ? `${url}${browser.location.hash}` : url
      if (effectiveReplace) browser.history.replaceState(state, '', nextUrl)
      else browser.history.pushState(state, '', nextUrl)
    }
    return (href && next.kind === 'manager-content' ? readManagerAddress(url) : undefined) ?? next
  }, [address, browser, isGuestReadOnly])
  // Keep the browser subscription across permission, registry and session-poll updates.
  useLayoutEffect(() => {
    if (!browser) return
    const read = () => {
      const next = readManagerAddress(browserAddress(browser)) ?? { kind: 'primary' as const, page: 'about' as const }
      if (JSON.stringify(next) !== JSON.stringify(entries.current.at(-1))) commit([next])
    }
    browser.addEventListener('popstate', read)
    if (browser.location.pathname !== '/') read()
    return () => browser.removeEventListener('popstate', read)
  }, [browser, commit])
  useEffect(() => {
    if (!browser || isGuestReadOnly) return
    if (browser.location.pathname === '/' && !browser.location.hash) {
      const initial = entries.current.at(-1)!
      // The initial registry can arrive after bootstrap. Wait for its source identity.
      if (initial.kind !== 'manager-content' || address(initial)) commit([write(initial, true)])
    }
  }, [address, browser, commit, isGuestReadOnly, write, snapshot?.settingsNavigationItems])
  useEffect(() => {
    storage?.setItem(PLAYGROUND_ROUTE_KEY, JSON.stringify(history))
  }, [history, storage])
  useEffect(() => {
    if (isGuestReadOnly) return
    writeStandaloneManagerRoute(standaloneStorage, route)
  }, [isGuestReadOnly, route, standaloneStorage])

  const navigate = useCallback((next: ManagerRoute) => {
    const normalized = write(normalizeManagerRoute(next), false)
    const current = entries.current
    if (JSON.stringify(current.at(-1)) !== JSON.stringify(normalized)) commit([...current, normalized])
  }, [commit, write])
  const replace = useCallback((next: ManagerRoute) => {
    const normalized = write(normalizeManagerRoute(next), true)
    if (JSON.stringify(entries.current.at(-1)) !== JSON.stringify(normalized)) {
      commit([...entries.current.slice(0, -1), normalized])
    }
  }, [commit, write])
  const openDetail = useCallback((root: ManagerRoute, detail: ManagerRoute) => {
    const parent = write(normalizeManagerRoute(root), false)
    commit(normalizeManagerHistory([parent, write(normalizeManagerRoute(detail), false)]))
  }, [commit, write])
  const back = useCallback(() => {
    if (browser && Number(browser.history.state?.cordisxManager?.depth) > 0) {
      browser.history.back()
      return
    }
    if (entries.current.length > 1) commit(entries.current.slice(0, -1))
    else if (browser) replace({ kind: 'primary', page: primaryFor(entries.current[0]!) })
  }, [browser, commit, replace])
  const capture = useCallback(() => history, [history])
  const restore = useCallback((next: readonly ManagerRoute[]) => {
    const restored = normalizeManagerHistory(next)
    commit([...restored.slice(0, -1), write(restored.at(-1)!, false)])
  }, [commit, write])
  return useMemo(
    () => ({ route, navigate, replace, openDetail, back, capture, restore, ...(browser ? { address } : {}) }),
    [address, back, browser, capture, navigate, openDetail, replace, restore, route],
  )
}

import { useCallback, useMemo, useRef, useState } from 'react'
import type {
  BrowserMeshNodeSummary,
  CdpTargetInfo,
  ConversationPaneRenderContext,
  PublicBrowserSessionSummary,
  PublicOpenBrowserWindow,
} from '../types.js'
import { pickFallbackTargetAfterClose, reconcileStableTargetOrder } from '../target-order.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'
import {
  deriveBrowserTabTitle,
  dispatchOpenBlankBrowserTabCommand,
  dispatchOpenBrowserHistoryTabCommand,
  dispatchOpenBrowserManageAccountsTabCommand,
  dispatchOpenBrowserManageDevicesTabCommand,
  dispatchOpenBrowserManagePagesTabCommand,
  dispatchOpenBrowserTabCommand,
} from './browser-cdp-pane-utils.js'
import type { BrowserScopedPageItem } from './BrowserManageSubViews.js'
import { type BrowserPagesSidebarMode, loadPagesSidebarMode, savePagesSidebarMode } from './BrowserPagesSidebar.js'

export function useBrowserManageAndPages(options: {
  readonly api: BrowserCdpApiClient
  readonly context: ConversationPaneRenderContext
  readonly zh: boolean
  readonly session: PublicBrowserSessionSummary | undefined
  readonly targets: readonly CdpTargetInfo[]
  readonly openWindows: readonly PublicOpenBrowserWindow[]
  readonly selectedSource: string
  readonly selectedNode: BrowserMeshNodeSummary | undefined
  readonly localNodeId: string | undefined
  readonly faviconDataUrl: string | undefined
  readonly resolveTabFavicon?: (input: {
    readonly sessionId?: string | undefined
    readonly targetId?: string | undefined
    readonly url?: string | undefined
    readonly directFavicon?: string | undefined
  }) => string | undefined
  readonly setTargets: (next: readonly CdpTargetInfo[]) => void
  readonly setSession: React.Dispatch<React.SetStateAction<PublicBrowserSessionSummary | undefined>>
  readonly setUrlInput: (next: string) => void
  readonly setOpenWindows: React.Dispatch<React.SetStateAction<readonly PublicOpenBrowserWindow[]>>
  readonly syncBoundPane: (
    boundSession: PublicBrowserSessionSummary,
    boundTarget?: {
      readonly targetId?: string | undefined
      readonly title?: string | undefined
      readonly url?: string | undefined
    },
  ) => void
  readonly handleAttachOpenWindow: (win: PublicOpenBrowserWindow) => Promise<void>
  readonly handleNavigateToSettings: (path: string) => void
  readonly reportAttachError: (err: unknown, fallbackUrl?: string) => void
  readonly showToast: (message: string) => void
}) {
  const {
    api,
    context,
    zh,
    session,
    targets,
    openWindows,
    selectedSource,
    selectedNode,
    localNodeId,
    faviconDataUrl,
    resolveTabFavicon,
    setTargets,
    setSession,
    setUrlInput,
    setOpenWindows,
    syncBoundPane,
    handleAttachOpenWindow,
    handleNavigateToSettings,
    reportAttachError,
    showToast,
  } = options

  const handleOpenManageAccounts = useCallback(() => {
    if (dispatchOpenBrowserManageAccountsTabCommand(zh)) return
    handleNavigateToSettings('/manager/app/browser-profiles-nav/browser-profiles')
  }, [handleNavigateToSettings, zh])

  const handleOpenManageDevices = useCallback(() => {
    if (dispatchOpenBrowserManageDevicesTabCommand(zh)) return
    context.updatePane({
      title: zh ? '设备管理' : 'Devices',
      params: { ...context.pane.params, view: 'manage-devices' },
    })
  }, [context, zh])

  const handleOpenManagePages = useCallback(() => {
    const profileId = session?.profileId
      ?? (selectedSource.startsWith('profile:') ? selectedSource.slice('profile:'.length) : undefined)
    if (
      dispatchOpenBrowserManagePagesTabCommand(zh, {
        sessionId: session?.sessionId,
        profileId,
        targetNodeId: selectedNode?.nodeId,
      })
    ) {
      return
    }
    context.updatePane({ title: zh ? '页面管理' : 'Pages', params: { ...context.pane.params, view: 'manage-pages' } })
  }, [context, selectedNode?.nodeId, selectedSource, session?.profileId, session?.sessionId, zh])

  const targetOrderBySessionRef = useRef<Map<string, string[]>>(new Map())

  const applyStableTargets = useCallback(
    (
      sessionId: string,
      rawTargets: readonly CdpTargetInfo[],
      appendedTargetIds?: readonly string[],
    ): readonly CdpTargetInfo[] => {
      const prevOrder = targetOrderBySessionRef.current.get(sessionId) ?? []
      const { ordered, nextOrder } = reconcileStableTargetOrder(prevOrder, rawTargets, appendedTargetIds)
      targetOrderBySessionRef.current.set(sessionId, [...nextOrder])
      return ordered
    },
    [],
  )

  const scopedPages = useMemo<readonly BrowserScopedPageItem[]>(() => {
    if (session) {
      const orderedTargets = applyStableTargets(session.sessionId, targets)
      return orderedTargets
        .filter(t => t.type === 'page')
        .map(t => {
          const openWindowFavicon = openWindows.find(
            w => w.sessionId === session.sessionId && w.targetId === t.targetId,
          )?.faviconDataUrl
          const cachedFavicon = resolveTabFavicon
            ? resolveTabFavicon({
              sessionId: session.sessionId,
              targetId: t.targetId,
              url: t.url,
              directFavicon: t.faviconDataUrl ?? openWindowFavicon,
            })
            : (t.faviconDataUrl ?? (t.targetId === session.activeTargetId ? faviconDataUrl : openWindowFavicon))
          return {
            id: `${session.sessionId}:${t.targetId}`,
            title: deriveBrowserTabTitle(t.title, t.url, zh),
            url: t.url,
            sessionId: session.sessionId,
            targetId: t.targetId,
            browserWindowId: t.browserWindowId,
            profileId: session.profileId,
            faviconDataUrl: cachedFavicon,
            active: session.activeTargetId ? t.targetId === session.activeTargetId : Boolean(t.active),
          }
        })
    }
    const selProfileId = selectedSource.startsWith('profile:') ? selectedSource.slice('profile:'.length) : undefined
    const selEndpointId = selectedSource.startsWith('discovered:')
      ? selectedSource.slice('discovered:'.length)
      : undefined
    return openWindows
      .filter(win => {
        if (selectedNode) {
          const matchesNode = selectedNode.isSelf
            ? !win.nodeId || win.isLocalNode || win.nodeId === selectedNode.nodeId || win.nodeId === localNodeId
            : win.nodeId === selectedNode.nodeId
          if (!matchesNode) return false
        }
        if (selEndpointId) return win.discoveredEndpointId === selEndpointId
        if (selProfileId && win.profileId) return win.profileId === selProfileId
        return true
      })
      .map(win => ({
        id: win.id,
        title: deriveBrowserTabTitle(win.title, win.url, zh),
        url: win.url,
        sessionId: win.sessionId,
        targetId: win.targetId,
        browserWindowId: win.browserWindowId,
        discoveredEndpointId: win.discoveredEndpointId,
        profileId: win.profileId,
        faviconDataUrl: resolveTabFavicon
          ? resolveTabFavicon({
            sessionId: win.sessionId,
            targetId: win.targetId,
            url: win.url,
            directFavicon: win.faviconDataUrl,
          })
          : win.faviconDataUrl,
        active: false,
      }))
  }, [
    applyStableTargets,
    faviconDataUrl,
    localNodeId,
    openWindows,
    resolveTabFavicon,
    selectedNode,
    selectedSource,
    session,
    targets,
    zh,
  ])

  const handleNewPage = useCallback(() => {
    if (session) {
      const knownIds = new Set(targets.map(t => t.targetId))
      void api.createTarget(session.sessionId, 'about:blank').then(nextTargets => {
        const newlyAddedIds = nextTargets.filter(t => !knownIds.has(t.targetId)).map(t => t.targetId)
        const orderedTargets = applyStableTargets(session.sessionId, nextTargets, newlyAddedIds)
        const createdTarget = (newlyAddedIds[0]
          ? orderedTargets.find(t => t.targetId === newlyAddedIds[0])
          : undefined)
          ?? orderedTargets.find(t => t.active)
          ?? orderedTargets[orderedTargets.length - 1]
        setTargets(orderedTargets)
        if (createdTarget) {
          const nextSession = {
            ...session,
            activeTargetId: createdTarget.targetId,
            activeUrl: createdTarget.url,
            activeTitle: createdTarget.title,
          }
          setSession(nextSession)
          setUrlInput(createdTarget.url === 'about:blank' ? '' : (createdTarget.url ?? ''))
          syncBoundPane(nextSession, createdTarget)
        }
      }).catch(err => {
        if (!dispatchOpenBrowserTabCommand(session, selectedNode?.nodeId, zh)) {
          reportAttachError(err)
        }
      })
      return
    }
    const profileId = selectedSource.startsWith('profile:') ? selectedSource.slice('profile:'.length) : undefined
    dispatchOpenBlankBrowserTabCommand(zh, { targetNodeId: selectedNode?.nodeId, profileId })
  }, [
    api,
    applyStableTargets,
    reportAttachError,
    selectedNode?.nodeId,
    selectedSource,
    session,
    setSession,
    setTargets,
    setUrlInput,
    syncBoundPane,
    targets,
    zh,
  ])

  const handleSelectPage = useCallback(
    (page: BrowserScopedPageItem) => {
      if (session && page.sessionId === session.sessionId && page.targetId) {
        void api.activateTarget(session.sessionId, page.targetId).then(nextTargets => {
          const orderedTargets = applyStableTargets(session.sessionId, nextTargets)
          const activeTarget = orderedTargets.find(t => t.targetId === page.targetId)
            ?? orderedTargets.find(t => t.active)
          const nextSession: PublicBrowserSessionSummary = {
            ...session,
            activeTargetId: activeTarget?.targetId ?? page.targetId,
            activeUrl: activeTarget?.url ?? page.url,
            activeTitle: activeTarget?.title ?? page.title,
          }
          setTargets(orderedTargets)
          setSession(nextSession)
          setUrlInput(nextSession.activeUrl ?? '')
          syncBoundPane(nextSession, activeTarget)
        }).catch(err => reportAttachError(err, page.url))
        return
      }
      const matchedWin = openWindows.find(w => w.id === page.id)
      if (matchedWin) {
        if (context.pane.params.view === 'manage-pages') {
          const nextParams = { ...context.pane.params }
          delete nextParams.view
          context.updatePane({ params: nextParams })
        }
        void handleAttachOpenWindow(matchedWin)
      }
    },
    [
      api,
      applyStableTargets,
      context,
      handleAttachOpenWindow,
      openWindows,
      reportAttachError,
      session,
      setSession,
      setTargets,
      setUrlInput,
      syncBoundPane,
    ],
  )

  const handleCloseManagedPage = useCallback(
    (page: BrowserScopedPageItem) => {
      if (!page.sessionId || !page.targetId) return
      const closedSessionId = page.sessionId
      const closedTargetId = page.targetId
      const isCurrentSession = Boolean(session && session.sessionId === closedSessionId)
      const closingActiveTab = Boolean(isCurrentSession && session?.activeTargetId === closedTargetId)
      const previousOrder = targetOrderBySessionRef.current.get(closedSessionId)
        ?? targets.map(t => t.targetId)

      const returnToNewTab = () => {
        setTargets([])
        setSession(undefined)
        setUrlInput('')
        const cleaned = { ...context.pane.params }
        delete cleaned.sessionId
        delete cleaned.targetId
        delete cleaned.url
        delete cleaned.explicitConnect
        context.updatePane({ title: zh ? '浏览器' : 'Browser', params: cleaned })
      }

      const applyActiveFallback = (
        currentSession: PublicBrowserSessionSummary,
        remainingTargets: readonly CdpTargetInfo[],
      ) => {
        const nextActive = remainingTargets.find(t => t.active && t.targetId !== closedTargetId)
          ?? pickFallbackTargetAfterClose(previousOrder, remainingTargets, closedTargetId)
        if (!nextActive) {
          returnToNewTab()
          return
        }
        const nextSession: PublicBrowserSessionSummary = {
          ...currentSession,
          activeTargetId: nextActive.targetId,
          activeUrl: nextActive.url,
          activeTitle: nextActive.title,
        }
        setTargets(remainingTargets.map(t => ({ ...t, active: t.targetId === nextActive.targetId })))
        setSession(nextSession)
        setUrlInput(nextSession.activeUrl ?? '')
        syncBoundPane(nextSession, nextActive)
      }

      setOpenWindows(prev => prev.filter(w => !(w.sessionId === closedSessionId && w.targetId === closedTargetId)))
      if (isCurrentSession && session) {
        const optimisticRemaining = applyStableTargets(
          session.sessionId,
          targets.filter(t => t.targetId !== closedTargetId),
        )
        if (closingActiveTab) {
          applyActiveFallback(session, optimisticRemaining)
        } else {
          setTargets(optimisticRemaining)
        }
      }

      void api.closeTarget(closedSessionId, closedTargetId).then(rawNextTargets => {
        const filteredNext = rawNextTargets.filter(t => t.targetId !== closedTargetId)
        if (isCurrentSession && session) {
          const orderedTargets = applyStableTargets(session.sessionId, filteredNext)
          if (closingActiveTab) {
            applyActiveFallback(session, orderedTargets)
          } else {
            setTargets(orderedTargets)
          }
        }
        setOpenWindows(prev => prev.filter(w => !(w.sessionId === closedSessionId && w.targetId === closedTargetId)))
      }).catch(() => {})
    },
    [
      api,
      applyStableTargets,
      context,
      session,
      setOpenWindows,
      setSession,
      setTargets,
      setUrlInput,
      syncBoundPane,
      targets,
      zh,
    ],
  )

  const [pagesSidebarMode, setPagesSidebarMode] = useState<BrowserPagesSidebarMode>(() => loadPagesSidebarMode())

  const handleRefreshPages = useCallback(() => {
    if (session) {
      void api.listTargets(session.sessionId)
        .then(nextTargets => setTargets(applyStableTargets(session.sessionId, nextTargets)))
        .catch(() => {})
      return
    }
    if (api.listOpenWindows) {
      void api.listOpenWindows().then(setOpenWindows).catch(() => {})
    }
  }, [api, applyStableTargets, session, setOpenWindows, setTargets])

  const handlePagesSidebarModeChange = useCallback(
    (next: BrowserPagesSidebarMode) => {
      setPagesSidebarMode(next)
      savePagesSidebarMode(next)
      if (next !== 'hidden') {
        handleRefreshPages()
      }
    },
    [handleRefreshPages],
  )

  const newTabMediaLoaders = useMemo(
    () => ({
      onLoadThumbnail: api.getThumbnail ? (sid: string, tid?: string) => api.getThumbnail!(sid, tid) : undefined,
      onLoadFavicon: api.getFavicon ? (sid: string, tid?: string) => api.getFavicon!(sid, tid) : undefined,
    }),
    [api],
  )

  const handleOpenAllHistory = useCallback(() => {
    if (dispatchOpenBrowserHistoryTabCommand(zh)) return
    context.updatePane({ title: zh ? '历史记录' : 'History', params: { ...context.pane.params, view: 'history' } })
  }, [context, zh])

  const handleCopyUrl = useCallback(
    async (url: string) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(url)
          showToast(zh ? '已复制当前链接' : 'URL copied')
        }
      } catch {
        showToast(zh ? '复制链接失败' : 'Failed to copy URL')
      }
    },
    [showToast, zh],
  )

  const handleOpenExternalUrl = useCallback((url: string) => {
    if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer')
  }, [])

  return {
    scopedPages,
    pagesSidebarMode,
    handlePagesSidebarModeChange,
    newTabMediaLoaders,
    handleOpenManagePages,
    handleOpenManageAccounts,
    handleOpenManageDevices,
    handleOpenAllHistory,
    handleCopyUrl,
    handleOpenExternalUrl,
    handleNewPage,
    handleSelectPage,
    handleCloseManagedPage,
    handleRefreshPages,
  }
}

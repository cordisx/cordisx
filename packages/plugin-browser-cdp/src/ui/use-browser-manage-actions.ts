import { useCallback, useMemo, useState } from 'react'
import type {
  BrowserMeshNodeSummary,
  CdpTargetInfo,
  ConversationPaneRenderContext,
  PublicBrowserSessionSummary,
  PublicOpenBrowserWindow,
} from '../types.js'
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
  readonly setTargets: (next: readonly CdpTargetInfo[]) => void
  readonly setSession: (next: PublicBrowserSessionSummary) => void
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

  const scopedPages = useMemo<readonly BrowserScopedPageItem[]>(() => {
    if (session) {
      return targets
        .filter(t => t.type === 'page')
        .map(t => {
          const cachedFavicon = t.targetId === session.activeTargetId
            ? faviconDataUrl
            : openWindows.find(w => w.sessionId === session.sessionId && w.targetId === t.targetId)?.faviconDataUrl
          return {
            id: `${session.sessionId}:${t.targetId}`,
            title: deriveBrowserTabTitle(t.title, t.url, zh),
            url: t.url,
            sessionId: session.sessionId,
            targetId: t.targetId,
            browserWindowId: t.browserWindowId,
            profileId: session.profileId,
            faviconDataUrl: cachedFavicon,
            active: t.targetId === session.activeTargetId || Boolean(t.active),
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
        faviconDataUrl: win.faviconDataUrl,
        active: false,
      }))
  }, [faviconDataUrl, localNodeId, openWindows, selectedNode, selectedSource, session, targets, zh])

  const handleNewPage = useCallback(() => {
    if (session) {
      void api.createTarget(session.sessionId, 'about:blank').then(nextTargets => {
        const createdTarget = nextTargets.find(t => t.active) ?? nextTargets[nextTargets.length - 1]
        setTargets(nextTargets)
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
    reportAttachError,
    selectedNode?.nodeId,
    selectedSource,
    session,
    setSession,
    setTargets,
    setUrlInput,
    syncBoundPane,
    zh,
  ])

  const handleSelectPage = useCallback(
    (page: BrowserScopedPageItem) => {
      if (session && page.sessionId === session.sessionId && page.targetId) {
        void api.activateTarget(session.sessionId, page.targetId).then(nextTargets => {
          const activeTarget = nextTargets.find(t => t.targetId === page.targetId) ?? nextTargets.find(t => t.active)
          const nextSession: PublicBrowserSessionSummary = {
            ...session,
            activeTargetId: activeTarget?.targetId ?? page.targetId,
            activeUrl: activeTarget?.url ?? page.url,
            activeTitle: activeTarget?.title ?? page.title,
          }
          setTargets(nextTargets)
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
      void api.closeTarget(page.sessionId, page.targetId).then(nextTargets => {
        if (session && session.sessionId === page.sessionId) setTargets(nextTargets)
        setOpenWindows(prev => prev.filter(w => !(w.sessionId === page.sessionId && w.targetId === page.targetId)))
      }).catch(() => {})
    },
    [api, session, setOpenWindows, setTargets],
  )

  const [pagesSidebarMode, setPagesSidebarMode] = useState<BrowserPagesSidebarMode>(() => loadPagesSidebarMode())

  const handleRefreshPages = useCallback(() => {
    if (session) {
      void api.listTargets(session.sessionId).then(setTargets).catch(() => {})
      return
    }
    if (api.listOpenWindows) {
      void api.listOpenWindows().then(setOpenWindows).catch(() => {})
    }
  }, [api, session, setOpenWindows, setTargets])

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

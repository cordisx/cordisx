import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type AdaptiveFramePoller, createAdaptiveFramePoller, type DesktopCuaPaneClient } from '../cua-pane-client.js'
import {
  canInteractDesktopCua,
  canObserveDesktopCua,
  type CuaDisplayInfo,
  type CuaMeshNodeSummary,
  type CuaWindowInfo,
  type CuaWindowSnapshot,
  type DesktopCuaTargetKind,
} from '../types.js'
import {
  formatDisplayKey,
  isDisplayTargetKey,
  selectInitialDisplay,
  selectInitialWindow,
} from './desktop-cua-pane-utils.js'

export interface UseDesktopCuaDiscoveryOptions {
  readonly client: DesktopCuaPaneClient
  readonly active: boolean
  readonly disablePolling: boolean
  readonly initialNodeId: string
  readonly persistedTargetKind?: DesktopCuaTargetKind | undefined
  readonly persistedDisplayId?: string | undefined
  readonly persistedWindowId?: number | undefined
  readonly persistedAppName?: string | undefined
  readonly persistedWindowTitle?: string | undefined
  readonly initialNodes?: readonly CuaMeshNodeSummary[] | undefined
  readonly initialDisplays?: readonly CuaDisplayInfo[] | undefined
  readonly initialWindows?: readonly CuaWindowInfo[] | undefined
  readonly initialSnapshot?: CuaWindowSnapshot | undefined
  readonly onError: (message: string) => void
}

/**
 * Manages Mesh node discovery, display + window enumeration, cached app icon lookup,
 * SWR focus/visibility revalidation, and adaptive polling for `DesktopCuaPane`.
 */
export function useDesktopCuaDiscovery({
  client,
  active,
  disablePolling,
  initialNodeId,
  persistedTargetKind,
  persistedDisplayId,
  persistedWindowId,
  persistedAppName,
  persistedWindowTitle,
  initialNodes,
  initialDisplays,
  initialWindows,
  initialSnapshot,
  onError,
}: UseDesktopCuaDiscoveryOptions) {
  const [nodes, setNodes] = useState<readonly CuaMeshNodeSummary[]>(initialNodes ?? [])
  const [nodesLoaded, setNodesLoaded] = useState(Boolean(initialNodes))
  const [selectedNodeId, setSelectedNodeId] = useState<string>(initialNodeId)
  const [displays, setDisplays] = useState<readonly CuaDisplayInfo[]>(initialDisplays ?? [])
  const [windows, setWindows] = useState<readonly CuaWindowInfo[]>(initialWindows ?? [])
  const [appIcons, setAppIcons] = useState<Readonly<Record<string, string>>>({})
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>(() => {
    if (persistedTargetKind === 'display' || persistedDisplayId) {
      const displayMatch = selectInitialDisplay(initialDisplays ?? [], persistedDisplayId)
      if (displayMatch) return formatDisplayKey(displayMatch)
    }
    const winMatch = selectInitialWindow(
      initialWindows ?? [],
      persistedWindowId,
      persistedAppName,
      persistedWindowTitle,
    )
    if (winMatch) return `${winMatch.pid}:${winMatch.windowId}`
    const fallbackDisplay = selectInitialDisplay(initialDisplays ?? [], persistedDisplayId)
    return fallbackDisplay ? formatDisplayKey(fallbackDisplay) : ''
  })
  const [snapshot, setSnapshot] = useState<CuaWindowSnapshot | undefined>(initialSnapshot)
  const [refreshingDiscovery, setRefreshingDiscovery] = useState(false)
  const [refreshNonce, setRefreshNonce] = useState(0)

  const pollerRef = useRef<AdaptiveFramePoller | null>(null)

  const selectedNode = useMemo(
    () => nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0],
    [nodes, selectedNodeId],
  )
  const selectedDisplay = useMemo(
    () => (isDisplayTargetKey(selectedTargetKey)
      ? displays.find(display => formatDisplayKey(display) === selectedTargetKey)
      : undefined),
    [displays, selectedTargetKey],
  )
  const selectedWindow = useMemo(
    () => (!isDisplayTargetKey(selectedTargetKey)
      ? windows.find(win => `${win.pid}:${win.windowId}` === selectedTargetKey)
      : undefined),
    [selectedTargetKey, windows],
  )

  const canObserve = Boolean(selectedNode && selectedNode.available && canObserveDesktopCua(selectedNode.accessLevel))
  const canInteract = Boolean(selectedNode && selectedNode.available && canInteractDesktopCua(selectedNode.accessLevel))

  const triggerDiscoveryRefresh = useCallback(() => {
    setRefreshNonce(prev => prev + 1)
  }, [])

  // Discover Mesh nodes advertising desktop-cua (with explicit refresh & SWR focus revalidation)
  useEffect(() => {
    if (initialNodes && refreshNonce === 0) return
    let mounted = true
    const controller = new AbortController()
    if (refreshNonce > 0) setRefreshingDiscovery(true)
    void client
      .listMeshCuaNodes(controller.signal)
      .then(list => {
        if (!mounted) return
        setNodes(list)
        setNodesLoaded(true)
        setRefreshingDiscovery(false)
        setSelectedNodeId(prev => {
          if (prev && list.some(node => node.nodeId === prev)) return prev
          const firstUsable = list.find(n => n.available && canObserveDesktopCua(n.accessLevel))
          return firstUsable?.nodeId ?? list[0]?.nodeId ?? ''
        })
      })
      .catch(() => {
        if (!mounted) return
        setNodesLoaded(true)
        setRefreshingDiscovery(false)
      })
    return () => {
      mounted = false
      controller.abort()
    }
  }, [client, initialNodes, refreshNonce])

  useEffect(() => {
    if (initialNodes || (canObserve && (windows.length > 0 || displays.length > 0))) return
    const handleRevalidate = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setRefreshNonce(prev => prev + 1)
    }
    window.addEventListener('focus', handleRevalidate)
    document.addEventListener('visibilitychange', handleRevalidate)
    return () => {
      window.removeEventListener('focus', handleRevalidate)
      document.removeEventListener('visibilitychange', handleRevalidate)
    }
  }, [canObserve, displays.length, initialNodes, windows.length])

  // Load displays, windows, and cached app icons when selected observable Mesh node changes
  useEffect(() => {
    if (initialWindows && refreshNonce === 0) return
    if (!selectedNode || !canObserve) {
      setDisplays([])
      setWindows([])
      setAppIcons({})
      setSelectedTargetKey('')
      setSnapshot(undefined)
      return
    }
    let mounted = true
    const controller = new AbortController()
    const invokeOpts = { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId, signal: controller.signal }

    void Promise.all([
      client.listDisplays ? client.listDisplays(selectedNode.nodeId, invokeOpts).catch(() => []) : Promise.resolve([]),
      client.listWindows(selectedNode.nodeId, {}, invokeOpts),
      typeof client.listApps === 'function' && client.getAppIcons
        ? client.listApps(selectedNode.nodeId, invokeOpts).catch(() => [])
        : Promise.resolve([]),
    ])
      .then(async ([displayList, windowList, appList]) => {
        if (!mounted) return
        setDisplays(displayList)
        setWindows(windowList)

        if (persistedTargetKind === 'display' || persistedDisplayId) {
          const chosenDisplay = selectInitialDisplay(displayList, persistedDisplayId)
          if (chosenDisplay) {
            setSelectedTargetKey(formatDisplayKey(chosenDisplay))
          } else {
            const chosenWin = selectInitialWindow(windowList, persistedWindowId, persistedAppName, persistedWindowTitle)
            setSelectedTargetKey(chosenWin ? `${chosenWin.pid}:${chosenWin.windowId}` : '')
          }
        } else {
          const chosenWin = selectInitialWindow(windowList, persistedWindowId, persistedAppName, persistedWindowTitle)
          if (chosenWin) {
            setSelectedTargetKey(`${chosenWin.pid}:${chosenWin.windowId}`)
          } else {
            const chosenDisplay = selectInitialDisplay(displayList, persistedDisplayId)
            setSelectedTargetKey(chosenDisplay ? formatDisplayKey(chosenDisplay) : '')
            if (!chosenDisplay) setSnapshot(undefined)
          }
        }

        if (client.getAppIcons && appList.length > 0 && windowList.length > 0) {
          const runningNames = new Set(windowList.map(win => win.appName))
          const iconCandidates = appList
            .filter(app => app.launchPath && runningNames.has(app.name))
            .slice(0, 16)
            .map(app => ({ name: app.name, launchPath: app.launchPath }))
          if (iconCandidates.length > 0) {
            const icons = await client.getAppIcons(selectedNode.nodeId, iconCandidates, invokeOpts).catch(() => ({}))
            if (mounted) setAppIcons(icons)
          }
        }
      })
      .catch(err => {
        if (!mounted || controller.signal.aborted) return
        onError(err instanceof Error ? err.message : 'Failed to list desktop targets')
      })

    return () => {
      mounted = false
      controller.abort()
    }
  }, [
    canObserve,
    client,
    initialWindows,
    onError,
    persistedAppName,
    persistedDisplayId,
    persistedTargetKind,
    persistedWindowId,
    persistedWindowTitle,
    refreshNonce,
    selectedNode,
  ])

  // Adaptive frame + AX-tree polling loop (supports both Window and Full-Display targets)
  useEffect(() => {
    if (disablePolling || !selectedNode || !canObserve || (!selectedWindow && !selectedDisplay)) {
      pollerRef.current?.stop()
      pollerRef.current = null
      return
    }

    let disposed = false
    const poller = createAdaptiveFramePoller({
      burstIntervalMs: 500,
      idleIntervalMs: 2500,
      burstTicks: 3,
      onTick: async signal => {
        const invokeOpts = { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId, signal }
        const next = selectedDisplay && client.getDesktopState
          ? await client.getDesktopState(
            selectedNode.nodeId,
            {
              displayId: selectedDisplay.displayId,
              displayIndex: selectedDisplay.index,
              fallbackBounds: { x: 0, y: 0, width: selectedDisplay.width, height: selectedDisplay.height },
            },
            invokeOpts,
          )
          : selectedWindow
          ? await client.getWindowState(
            selectedNode.nodeId,
            {
              pid: selectedWindow.pid,
              windowId: selectedWindow.windowId,
              includeScreenshot: true,
              fallbackWindowBounds: selectedWindow.bounds,
            },
            invokeOpts,
          )
          : undefined
        if (!disposed && next) {
          setSnapshot(next)
        }
      },
    })
    pollerRef.current = poller
    poller.setActive(active)
    poller.start()

    return () => {
      disposed = true
      poller.stop()
      if (pollerRef.current === poller) {
        pollerRef.current = null
      }
    }
  }, [active, canObserve, client, disablePolling, selectedDisplay, selectedNode, selectedWindow])

  useEffect(() => {
    pollerRef.current?.setActive(active)
  }, [active])

  return {
    nodes,
    nodesLoaded,
    selectedNode,
    setSelectedNodeId,
    displays,
    windows,
    appIcons,
    selectedTargetKey,
    setSelectedTargetKey,
    selectedDisplay,
    selectedWindow,
    snapshot,
    canObserve,
    canInteract,
    refreshingDiscovery,
    triggerDiscoveryRefresh,
    pollerRef,
  }
}

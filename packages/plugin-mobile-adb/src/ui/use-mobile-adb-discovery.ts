import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type AdaptiveFramePoller, createAdaptiveFramePoller, type MobileAdbClient } from '../mobile-adb-client.js'
import {
  type AdbDeviceDescriptor,
  type AdbDeviceSnapshot,
  type AdbMeshNodeSummary,
  canFullControlMobileAdb,
  canInteractMobileAdb,
  canObserveMobileAdb,
} from '../types.js'
import { selectInitialDevice } from './mobile-adb-pane-utils.js'

export interface UseMobileAdbDiscoveryOptions {
  readonly client: MobileAdbClient
  readonly active: boolean
  readonly disablePolling: boolean
  readonly initialNodeId: string
  readonly persistedSerial?: string | undefined
  readonly initialNodes?: readonly AdbMeshNodeSummary[] | undefined
  readonly initialDevices?: readonly AdbDeviceDescriptor[] | undefined
  readonly initialSnapshot?: AdbDeviceSnapshot | undefined
  readonly onError: (message: string) => void
}

/**
 * Manages Mesh node discovery, Android device listing, SWR focus/visibility revalidation,
 * and adaptive frame + uiautomator polling for `MobileAdbPane`.
 */
export function useMobileAdbDiscovery({
  client,
  active,
  disablePolling,
  initialNodeId,
  persistedSerial,
  initialNodes,
  initialDevices,
  initialSnapshot,
  onError,
}: UseMobileAdbDiscoveryOptions) {
  const [nodes, setNodes] = useState<readonly AdbMeshNodeSummary[]>(initialNodes ?? [])
  const [nodesLoaded, setNodesLoaded] = useState(Boolean(initialNodes))
  const [selectedNodeId, setSelectedNodeId] = useState<string>(initialNodeId)
  const [devices, setDevices] = useState<readonly AdbDeviceDescriptor[]>(initialDevices ?? [])
  const [selectedSerial, setSelectedSerial] = useState<string>(
    () => selectInitialDevice(initialDevices ?? [], persistedSerial)?.serial ?? '',
  )
  const [snapshot, setSnapshot] = useState<AdbDeviceSnapshot | undefined>(initialSnapshot)
  const [refreshingDiscovery, setRefreshingDiscovery] = useState(false)
  const [refreshNonce, setRefreshNonce] = useState(0)

  const pollerRef = useRef<AdaptiveFramePoller | null>(null)

  const selectedNode = useMemo(
    () => nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0],
    [nodes, selectedNodeId],
  )
  const selectedDevice = useMemo(
    () => devices.find(dev => dev.serial === selectedSerial),
    [devices, selectedSerial],
  )

  const canObserve = Boolean(selectedNode && selectedNode.available && canObserveMobileAdb(selectedNode.accessLevel))
  const canInteract = Boolean(selectedNode && selectedNode.available && canInteractMobileAdb(selectedNode.accessLevel))
  const canFullControl = Boolean(
    selectedNode && selectedNode.available && canFullControlMobileAdb(selectedNode.accessLevel),
  )

  const triggerDiscoveryRefresh = useCallback(() => {
    setRefreshNonce(prev => prev + 1)
  }, [])

  // Discover Mesh nodes advertising mobile-adb (with explicit refresh & SWR focus revalidation)
  useEffect(() => {
    if (initialNodes && refreshNonce === 0) return
    let mounted = true
    const controller = new AbortController()
    if (refreshNonce > 0) setRefreshingDiscovery(true)
    void client
      .listMeshAdbNodes(controller.signal)
      .then(list => {
        if (!mounted) return
        setNodes(list)
        setNodesLoaded(true)
        setRefreshingDiscovery(false)
        setSelectedNodeId(prev => {
          if (prev && list.some(node => node.nodeId === prev)) return prev
          const firstUsable = list.find(n => n.available && canObserveMobileAdb(n.accessLevel))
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
    if (initialNodes || (canObserve && devices.length > 0)) return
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
  }, [canObserve, devices.length, initialNodes])

  const loadDevicesForNode = useCallback(
    async (node: AdbMeshNodeSummary, signal?: AbortSignal) => {
      const list = await client.listDevices(node.nodeId, {
        zoneId: node.zoneId,
        viaNodeId: node.viaNodeId,
        signal,
      })
      setDevices(list)
      const chosen = selectInitialDevice(list, persistedSerial)
      if (chosen) {
        setSelectedSerial(chosen.serial)
      } else {
        setSelectedSerial('')
        setSnapshot(undefined)
      }
      return list
    },
    [client, persistedSerial],
  )

  useEffect(() => {
    if (initialDevices && refreshNonce === 0) return
    if (!selectedNode || !canObserve) {
      setDevices([])
      setSelectedSerial('')
      setSnapshot(undefined)
      return
    }
    let mounted = true
    const controller = new AbortController()
    void loadDevicesForNode(selectedNode, controller.signal).catch(err => {
      if (!mounted || controller.signal.aborted) return
      onError(err instanceof Error ? err.message : 'Failed to list Android devices')
    })
    return () => {
      mounted = false
      controller.abort()
    }
  }, [canObserve, initialDevices, loadDevicesForNode, onError, refreshNonce, selectedNode])

  // Adaptive frame + uiautomator polling loop (~600ms burst, ~2500ms idle)
  useEffect(() => {
    if (disablePolling || !selectedNode || !canObserve || !selectedDevice || selectedDevice.state !== 'device') {
      pollerRef.current?.stop()
      pollerRef.current = null
      return
    }

    let disposed = false
    const poller = createAdaptiveFramePoller({
      burstIntervalMs: 600,
      idleIntervalMs: 2500,
      burstTicks: 3,
      onTick: async signal => {
        const next = await client.captureSnapshot(
          selectedNode.nodeId,
          selectedDevice.serial,
          selectedNode.accessLevel,
          {
            zoneId: selectedNode.zoneId,
            viaNodeId: selectedNode.viaNodeId,
            signal,
            fallbackWidth: selectedDevice.width,
            fallbackHeight: selectedDevice.height,
          },
        )
        if (!disposed) {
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
  }, [active, canObserve, client, disablePolling, selectedDevice, selectedNode])

  useEffect(() => {
    pollerRef.current?.setActive(active)
  }, [active])

  return {
    nodes,
    nodesLoaded,
    selectedNode,
    selectedNodeId,
    setSelectedNodeId,
    devices,
    selectedDevice,
    setSelectedSerial,
    snapshot,
    canObserve,
    canInteract,
    canFullControl,
    refreshingDiscovery,
    triggerDiscoveryRefresh,
    loadDevicesForNode,
    pollerRef,
  }
}

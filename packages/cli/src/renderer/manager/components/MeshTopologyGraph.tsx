import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { MeshSharedModelServiceDescriptor } from '../../../mesh/model-proxy.js'
import type { MeshNodeDescriptor, MeshStatusResponse, MeshZoneId } from '../../../mesh/protocol-v1.js'
import {
  inferMeshDeviceKind,
  inferMeshTransportKind,
  type MeshDeviceKind,
  type MeshTopologyEdge,
  type MeshTopologyGraphResponse,
  type MeshTopologyNode,
  type MeshTopologyReachability,
  type MeshTopologyZone,
  type MeshTransportKind,
} from '../../../mesh/topology-types.js'
import type { PanZoomCanvasHandle } from '../../../ui.js'
import { PanZoomCanvas } from '../../host-ui/PanZoomCanvas.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'

export function buildFallbackTopologyGraph(
  status: MeshStatusResponse,
  localExports: readonly MeshSharedModelServiceDescriptor[],
  remoteServices: readonly MeshSharedModelServiceDescriptor[],
): MeshTopologyGraphResponse {
  const sharedByNode = new Map<string, Set<string>>()
  for (const svc of [...localExports, ...remoteServices]) {
    if (!svc.enabled) continue
    const set = sharedByNode.get(svc.originNodeId) ?? new Set<string>()
    set.add(svc.serviceId)
    sharedByNode.set(svc.originNodeId, set)
  }
  const selfZones: readonly MeshZoneId[] = status.zones && status.zones.length > 0
    ? status.zones.map(z => z.zoneId)
    : (status.self.zoneIds && status.self.zoneIds.length > 0 ? status.self.zoneIds : ['zone:default'])
  const selfModels = [...(sharedByNode.get(status.self.nodeId) ?? [])].sort()
  const selfNode: MeshTopologyNode = {
    nodeId: status.self.nodeId,
    displayName: status.self.displayName,
    isSelf: true,
    deviceKind: inferMeshDeviceKind(status.self),
    health: status.self.health,
    zoneIds: selfZones,
    primaryZoneId: selfZones[0] ?? 'zone:default',
    platform: `${status.self.capabilities.os}/${status.self.capabilities.arch}`,
    cordisxVersion: status.self.cordisxVersion,
    activeSessionCount: status.self.activeSessionCount,
    ...(status.self.endpoints[0]?.url ? { endpointUrl: status.self.endpoints[0].url } : {}),
    groups: status.self.groups,
    sharedModelCount: selfModels.length,
    sharedModelIds: selfModels,
    lastSeenHlc: status.self.lastSeenHlc,
  }
  const policies = status.peerLinkPolicies ?? {}
  const nodes: MeshTopologyNode[] = [selfNode]
  const edges: MeshTopologyEdge[] = []
  const reachability: MeshTopologyReachability[] = []
  const peerById = new Map<string, MeshNodeDescriptor>(status.peers.map(p => [p.nodeId, p]))
  for (const peer of status.peers) {
    const policy = policies[peer.nodeId]
    const zoneId: MeshZoneId = policy?.zoneId ?? peer.zoneId ?? 'zone:default'
    const models = [...(sharedByNode.get(peer.nodeId) ?? [])].sort()
    nodes.push({
      nodeId: peer.nodeId,
      displayName: peer.displayName,
      isSelf: false,
      deviceKind: inferMeshDeviceKind(peer),
      health: peer.health,
      zoneIds: [zoneId],
      primaryZoneId: zoneId,
      platform: `${peer.capabilities.os}/${peer.capabilities.arch}`,
      cordisxVersion: peer.cordisxVersion,
      activeSessionCount: peer.activeSessionCount,
      ...(peer.endpoints[0]?.url ? { endpointUrl: peer.endpoints[0].url } : {}),
      groups: peer.groups,
      sharedModelCount: models.length,
      sharedModelIds: models,
      lastSeenHlc: peer.lastSeenHlc,
      ...(policy ? { linkPolicy: policy } : {}),
    })
    const viaId = peer.tags?.viaNodeId?.trim()
    const viaPeer = viaId ? peerById.get(viaId) : undefined
    const viaPolicy = viaPeer ? policies[viaPeer.nodeId] : undefined
    const canDelegate = Boolean(
      viaPeer
        && (viaPolicy?.zoneId ?? viaPeer.zoneId ?? 'zone:default') === zoneId
        && (viaPolicy?.relayMembership ?? true),
    )
    const dir = policy?.controlDirection ?? 'mutual'
    const relay = policy?.relayMembership ?? true
    edges.push({
      id: `${canDelegate && viaPeer ? 'delegated' : 'direct'}:${
        canDelegate && viaPeer ? viaPeer.nodeId : selfNode.nodeId
      }:${peer.nodeId}:${zoneId}`,
      sourceNodeId: canDelegate && viaPeer ? viaPeer.nodeId : selfNode.nodeId,
      targetNodeId: peer.nodeId,
      zoneId,
      transportKind: inferMeshTransportKind(peer),
      controlDirection: dir,
      relayMembership: relay,
      exportScopes: policy?.exportScopes ?? [zoneId],
      maxDelegatedHops: policy?.maxDelegatedHops ?? 4,
      kind: canDelegate && viaPeer ? 'delegated' : 'direct',
      ...(canDelegate && viaPeer ? { viaNodeId: viaPeer.nodeId } : {}),
      isolationWall: !relay,
    })
    reachability.push({
      fromNodeId: selfNode.nodeId,
      toNodeId: peer.nodeId,
      zoneId,
      hops: canDelegate && viaPeer ? [selfNode.nodeId, viaPeer.nodeId, peer.nodeId] : [selfNode.nodeId, peer.nodeId],
      direct: !(canDelegate && viaPeer),
      ...(canDelegate && viaPeer ? { viaNodeId: viaPeer.nodeId } : {}),
      canManage: dir === 'mutual' || dir === 'manage-outbound',
      canObserve: dir !== 'managed-inbound',
      isolationWall: !relay,
    })
  }
  const zones = (status.zones && status.zones.length > 0
    ? status.zones
    : [{
      zoneId: 'zone:default' as MeshZoneId,
      meshId: status.meshId,
      peerCount: status.peers.length,
      activePeerCount: status.peers.filter(p => p.health === 'healthy').length,
      versionVector: {},
    }]).map(z => ({
      zoneId: z.zoneId,
      ...(z.displayName ? { displayName: z.displayName } : {}),
      meshId: z.meshId,
      nodeIds: nodes.filter(n => n.zoneIds.includes(z.zoneId)).map(n => n.nodeId),
      peerCount: z.peerCount,
      activePeerCount: z.activePeerCount,
    }))
  return {
    schemaVersion: 'mesh/v1',
    ok: true,
    localNodeId: selfNode.nodeId,
    meshId: status.meshId,
    nodes,
    edges,
    zones,
    reachability,
    generatedAt: new Date().toISOString(),
  }
}

export type MeshTopologySelection =
  | { readonly kind: 'node'; readonly nodeId: string }
  | { readonly kind: 'edge'; readonly edgeId: string }
  | null

export interface MeshTopologyGraphProps {
  readonly locale: string
  readonly graph: MeshTopologyGraphResponse
  readonly selectedZone: string
  readonly selection: MeshTopologySelection
  readonly onSelect: (selection: MeshTopologySelection) => void
  readonly onOpenAddDialog?: () => void
  readonly canManage?: boolean
  readonly fullHeight?: boolean
  readonly matchedNodeIds?: ReadonlySet<string> | null
}

export const TOPOLOGY_NODE_W = 204
export const TOPOLOGY_NODE_H = 70
const NODE_W = TOPOLOGY_NODE_W
const NODE_H = TOPOLOGY_NODE_H
const COL_GAP = 114
const ROW_GAP = 22
const HULL_PAD_X = 24
const HULL_PAD_TOP = 44
const HULL_PAD_BOTTOM = 24
const ZONE_GAP_Y = 24
const CANVAS_PAD = 28

export interface PositionedTopologyNode {
  readonly node: MeshTopologyNode
  readonly x: number
  readonly y: number
}

export interface PositionedZoneHull {
  readonly zone: MeshTopologyZone
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly enclosedNodeIds: readonly string[]
  readonly hasHealthyNode: boolean
}

export interface TopologyLayout {
  readonly width: number
  readonly height: number
  readonly nodes: readonly PositionedTopologyNode[]
  readonly nodeMap: ReadonlyMap<string, PositionedTopologyNode>
  readonly hulls: readonly PositionedZoneHull[]
  readonly edges: readonly MeshTopologyEdge[]
}

function deviceKindCopyKey(kind: MeshDeviceKind): MeshCopyKey {
  if (kind === 'desktop') return 'mesh.device.desktop'
  if (kind === 'server') return 'mesh.device.server'
  if (kind === 'mobile') return 'mesh.device.mobile'
  if (kind === 'remote-desktop') return 'mesh.device.remote-desktop'
  if (kind === 'gateway') return 'mesh.device.gateway'
  return 'mesh.device.other'
}

function healthColor(health: MeshTopologyNode['health']): string {
  if (health === 'healthy') return 'var(--cx-success, #2ba471)'
  if (health === 'offline') return 'var(--cx-danger, #e34d59)'
  if (health === 'reconciling') return 'var(--cx-primary, #3d4755)'
  return 'var(--cx-warning, #ed7b2f)'
}

export function DeviceGlyphSvg({ kind }: { readonly kind: MeshDeviceKind }) {
  if (kind === 'desktop' || kind === 'laptop') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <rect x="2.5" y="3.5" width="15" height="10" rx="2" />
        <path d={kind === 'laptop' ? 'M1.8 16H18.2' : 'M7.5 16.5H12.5'} />
        {kind === 'desktop' ? <path d="M10 13.5V16.5" /> : null}
      </g>
    )
  }
  if (kind === 'browser') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <rect x="2.5" y="3.2" width="15" height="13.6" rx="2" />
        <path d="M2.5 7.2H17.5" />
        <path d="M5.5 5.2H5.51M8 5.2H8.01" />
        <circle cx="10" cy="12" r="2.3" />
      </g>
    )
  }
  if (kind === 'terminal') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
        <path d="M6 8.2L8.5 10.2L6 12.2M10.5 12.2H14" />
      </g>
    )
  }
  if (kind === 'container' || kind === 'sandbox') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="M10 2.8L16.5 6.4V13.6L10 17.2L3.5 13.6V6.4L10 2.8Z" />
        <path d="M3.5 6.4L10 10L16.5 6.4M10 10V17.2" />
      </g>
    )
  }
  if (kind === 'server') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <rect x="3" y="3" width="14" height="5.5" rx="1.5" />
        <rect x="3" y="11.5" width="14" height="5.5" rx="1.5" />
        <path d="M6 5.75H6.01M6 14.25H6.01M9.5 5.75H14M9.5 14.25H14" />
      </g>
    )
  }
  if (kind === 'mobile' || kind === 'simulator') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <rect x="5.5" y="2.5" width="9" height="15" rx="2" />
        <path d="M9 14.75H11" />
      </g>
    )
  }
  if (kind === 'remote-desktop' || kind === 'desktop-session') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <rect x="2.5" y="3.5" width="15" height="10" rx="2" />
        <path d="M7 16.5H13" />
        <path d="M7.5 6.8L12.5 8.8L10.3 9.7L9.4 11.8L7.5 6.8Z" />
      </g>
    )
  }
  if (kind === 'gateway') {
    return (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <rect x="3" y="11" width="14" height="5.5" rx="1.8" />
        <path d="M6.5 13.75H6.51M9.5 13.75H9.51M13 13.75H14.5" />
        <path d="M7 8.5C8.6 6.9 11.4 6.9 13 8.5" />
        <path d="M4.8 6.3C7.7 3.4 12.3 3.4 15.2 6.3" />
      </g>
    )
  }
  return (
    <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <circle cx="10" cy="4.5" r="2.2" />
      <circle cx="4.8" cy="14.5" r="2.2" />
      <circle cx="15.2" cy="14.5" r="2.2" />
      <path d="M8.7 6.5L6.1 12.4M11.3 6.5L13.9 12.4M7.2 14.5H12.8" />
    </g>
  )
}

function zonePillWidth(zoneId: string): number {
  return Math.max(106, Math.ceil(zoneId.length * 7.2 + 28))
}

export function computeTopologyLayout(graph: MeshTopologyGraphResponse, selectedZone: string): TopologyLayout {
  const visibleZones = selectedZone === 'all'
    ? graph.zones
    : graph.zones.filter(z => z.zoneId === selectedZone)

  const selfNode = graph.nodes.find(n => n.isSelf) ?? graph.nodes[0]
  if (!selfNode) {
    return { width: 320, height: 220, nodes: [], nodeMap: new Map(), hulls: [], edges: [] }
  }

  const fallbackZoneId: MeshZoneId = selectedZone !== 'all'
    ? (selectedZone as MeshZoneId)
    : selfNode.primaryZoneId

  const rawZonesToRender: readonly MeshTopologyZone[] = visibleZones.length > 0
    ? visibleZones
    : [{
      zoneId: fallbackZoneId,
      meshId: graph.meshId,
      nodeIds: [selfNode.nodeId],
      peerCount: 0,
      activePeerCount: 0,
    }]

  const visibleZoneSet = new Set(rawZonesToRender.map(z => z.zoneId))
  const visibleEdges = graph.edges.filter(edge => selectedZone === 'all' || visibleZoneSet.has(edge.zoneId))
  const visiblePeers = graph.nodes.filter(
    node => !node.isSelf && (selectedZone === 'all' || visibleZoneSet.has(node.primaryZoneId)),
  )

  const delegatedTargets = new Set(
    visibleEdges.filter(e => e.kind === 'delegated').map(e => e.targetNodeId),
  )

  const zonesContainingSelf = rawZonesToRender.filter(
    z => selfNode.zoneIds.includes(z.zoneId) || selfNode.primaryZoneId === z.zoneId,
  )

  // Enclose the local node INSIDE its zone hull whenever there is a single visible
  // zone, the local node belongs to a single visible zone, or there are no remote peers
  // yet (avoiding a detached empty zone box floating beside the local node).
  const selfEnclosedInZone = rawZonesToRender.length === 1
    || zonesContainingSelf.length <= 1
    || visiblePeers.length === 0

  const positionedNodes: PositionedTopologyNode[] = []
  const hulls: PositionedZoneHull[] = []

  if (selfEnclosedInZone) {
    const selfZoneId: MeshZoneId = zonesContainingSelf.find(z => z.zoneId === selfNode.primaryZoneId)?.zoneId
      ?? zonesContainingSelf[0]?.zoneId
      ?? rawZonesToRender[0]!.zoneId

    // Omit empty non-self zones when there are no peers so we never draw empty ghost hulls.
    const zonesToRender = visiblePeers.length === 0
      ? rawZonesToRender.filter(z => z.zoneId === selfZoneId)
      : rawZonesToRender.filter(
        z => z.zoneId === selfZoneId || visiblePeers.some(p => p.primaryZoneId === z.zoneId),
      )

    let cursorY = CANVAS_PAD
    let maxRight = CANVAS_PAD + HULL_PAD_X * 2 + NODE_W

    for (const zone of zonesToRender) {
      const includesSelf = zone.zoneId === selfZoneId
      const zonePeers = visiblePeers.filter(p => p.primaryZoneId === zone.zoneId)
      const directPeers = zonePeers.filter(p => !delegatedTargets.has(p.nodeId))
      const delegatedPeers = zonePeers.filter(p => delegatedTargets.has(p.nodeId))

      const columns: (readonly MeshTopologyNode[])[] = []
      if (includesSelf) columns.push([selfNode])
      if (directPeers.length > 0) columns.push(directPeers)
      if (delegatedPeers.length > 0) columns.push(delegatedPeers)

      const colCount = Math.max(1, columns.length)
      const rowCount = Math.max(1, ...columns.map(col => col.length))
      const innerHeight = rowCount * NODE_H + Math.max(0, rowCount - 1) * ROW_GAP
      const hullHeight = HULL_PAD_TOP + innerHeight + HULL_PAD_BOTTOM
      const contentWidth = colCount * NODE_W + Math.max(0, colCount - 1) * COL_GAP
      const hullWidth = Math.max(HULL_PAD_X * 2 + contentWidth, zonePillWidth(zone.zoneId) + 32)
      const hullX = CANVAS_PAD
      const enclosedNodes = columns.flat()

      hulls.push({
        zone,
        x: hullX,
        y: cursorY,
        width: hullWidth,
        height: hullHeight,
        enclosedNodeIds: enclosedNodes.map(n => n.nodeId),
        hasHealthyNode: enclosedNodes.some(n => n.health === 'healthy') || zone.activePeerCount > 0,
      })

      columns.forEach((colNodes, colIdx) => {
        const colX = hullX + HULL_PAD_X + colIdx * (NODE_W + COL_GAP)
        const blockH = colNodes.length * NODE_H + Math.max(0, colNodes.length - 1) * ROW_GAP
        const startY = cursorY + HULL_PAD_TOP + Math.max(0, Math.round((innerHeight - blockH) / 2))
        colNodes.forEach((node, rowIdx) => {
          positionedNodes.push({
            node,
            x: colX,
            y: startY + rowIdx * (NODE_H + ROW_GAP),
          })
        })
      })

      maxRight = Math.max(maxRight, hullX + hullWidth)
      cursorY += hullHeight + ZONE_GAP_Y
    }

    const totalHeight = Math.max(180, cursorY - ZONE_GAP_Y + CANVAS_PAD)
    const nodeMap = new Map<string, PositionedTopologyNode>(positionedNodes.map(item => [item.node.nodeId, item]))
    return {
      width: maxRight + CANVAS_PAD,
      height: totalHeight,
      nodes: positionedNodes,
      nodeMap,
      hulls,
      edges: visibleEdges,
    }
  }

  // Multi-zone bridge mode: local node bridges multiple peer-populated zones on the left.
  const selfX = CANVAS_PAD
  const hullStartX = selfX + NODE_W + COL_GAP
  const directPeerX = hullStartX + HULL_PAD_X
  const delegatedPeerX = directPeerX + NODE_W + COL_GAP

  let cursorY = CANVAS_PAD
  let maxRight = hullStartX + HULL_PAD_X * 2 + NODE_W

  for (const zone of rawZonesToRender) {
    const zonePeers = visiblePeers.filter(p => p.primaryZoneId === zone.zoneId)
    const directPeers = zonePeers.filter(p => !delegatedTargets.has(p.nodeId))
    const delegatedPeers = zonePeers.filter(p => delegatedTargets.has(p.nodeId))

    const rowCount = Math.max(1, directPeers.length, delegatedPeers.length)
    const innerHeight = rowCount * NODE_H + Math.max(0, rowCount - 1) * ROW_GAP
    const hullHeight = HULL_PAD_TOP + innerHeight + HULL_PAD_BOTTOM
    const hasDelegated = delegatedPeers.length > 0
    const rawHullWidth = hasDelegated
      ? HULL_PAD_X * 2 + NODE_W * 2 + COL_GAP
      : HULL_PAD_X * 2 + NODE_W
    const hullWidth = Math.max(rawHullWidth, zonePillWidth(zone.zoneId) + 32)

    hulls.push({
      zone,
      x: hullStartX,
      y: cursorY,
      width: hullWidth,
      height: hullHeight,
      enclosedNodeIds: zonePeers.map(p => p.nodeId),
      hasHealthyNode: zonePeers.some(p => p.health === 'healthy') || zone.activePeerCount > 0,
    })

    const directBlockH = directPeers.length * NODE_H + Math.max(0, directPeers.length - 1) * ROW_GAP
    const directStartY = cursorY + HULL_PAD_TOP + Math.max(0, Math.round((innerHeight - directBlockH) / 2))
    directPeers.forEach((peer, idx) => {
      positionedNodes.push({
        node: peer,
        x: directPeerX,
        y: directStartY + idx * (NODE_H + ROW_GAP),
      })
    })

    const delegatedBlockH = delegatedPeers.length * NODE_H + Math.max(0, delegatedPeers.length - 1) * ROW_GAP
    const delegatedStartY = cursorY + HULL_PAD_TOP + Math.max(0, Math.round((innerHeight - delegatedBlockH) / 2))
    delegatedPeers.forEach((peer, idx) => {
      positionedNodes.push({
        node: peer,
        x: delegatedPeerX,
        y: delegatedStartY + idx * (NODE_H + ROW_GAP),
      })
    })

    maxRight = Math.max(maxRight, hullStartX + hullWidth)
    cursorY += hullHeight + ZONE_GAP_Y
  }

  const totalHeight = Math.max(220, cursorY - ZONE_GAP_Y + CANVAS_PAD)
  const selfY = Math.max(CANVAS_PAD, Math.round((totalHeight - NODE_H) / 2))
  positionedNodes.unshift({
    node: selfNode,
    x: selfX,
    y: selfY,
  })

  const nodeMap = new Map<string, PositionedTopologyNode>(positionedNodes.map(item => [item.node.nodeId, item]))
  return {
    width: maxRight + CANVAS_PAD,
    height: totalHeight,
    nodes: positionedNodes,
    nodeMap,
    hulls,
    edges: visibleEdges,
  }
}

function transportShortLabel(kind: MeshTransportKind, locale: string): string {
  if (kind === 'http') return meshCopy(locale, 'mesh.transport.http')
  if (kind === 'lan') return meshCopy(locale, 'mesh.transport.lan')
  if (kind === 'ssh') return meshCopy(locale, 'mesh.transport.ssh')
  if (kind === 'usb') return 'USB'
  if (kind === 'bluetooth') return meshCopy(locale, 'mesh.transport.bluetooth')
  if (kind === 'channel') return locale.toLowerCase().startsWith('zh') ? '通道' : 'Channel'
  return kind.toUpperCase()
}

function estimateBadgeWidth(text: string): number {
  let units = 0
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x2e80 ? 11.5 : 6.8
  }
  return Math.max(52, Math.round(units + 18))
}

function edgeDirectionGlyph(direction: MeshTopologyEdge['controlDirection']): string {
  if (direction === 'mutual') return '⇄'
  if (direction === 'manage-outbound') return '→'
  if (direction === 'managed-inbound') return '←'
  return '⋯'
}

export function MeshTopologyGraph({
  locale,
  graph,
  selectedZone,
  selection,
  onSelect,
  onOpenAddDialog,
  canManage = true,
  fullHeight = false,
  matchedNodeIds = null,
}: MeshTopologyGraphProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const controllerRef = useRef<PanZoomCanvasHandle>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  })

  useEffect(() => {
    if (!fullHeight) return
    const host = shellRef.current?.querySelector<HTMLElement>('.cxm-topology-canvas')
    if (!host) return
    const measure = () => {
      const nextW = Math.round(host.clientWidth)
      const nextH = Math.round(host.clientHeight)
      setStageSize(prev => prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [fullHeight])

  const layout = useMemo(() => computeTopologyLayout(graph, selectedZone), [graph, selectedZone])
  const svgWidth = fullHeight ? Math.max(layout.width, stageSize.width) : layout.width
  const svgHeight = fullHeight ? Math.max(layout.height, stageSize.height) : layout.height
  const offsetX = fullHeight ? Math.max(0, Math.round((svgWidth - layout.width) / 2)) : 0
  const offsetY = fullHeight ? Math.max(0, Math.round((svgHeight - layout.height) / 2)) : 0
  const hasSearchFilter = matchedNodeIds !== null

  const canvasShell = (
    <div
      ref={shellRef}
      className={fullHeight ? 'cxm-topology-shell cxm-topology-shell--full' : 'cxm-topology-shell'}
      data-mesh-topology-shell="true"
    >
      <PanZoomCanvas
        className={fullHeight ? 'cxm-topology-canvas cxm-topology-canvas--full' : 'cxm-topology-canvas'}
        fill={fullHeight}
        style={fullHeight ? undefined : { height: `${Math.min(480, Math.max(280, layout.height + 8))}px` }}
        controllerRef={controllerRef}
        aria-label={t('mesh.topology.canvasLabel')}
        minScale={0.5}
        maxScale={2.2}
        initialScale={1}
        controls={{
          fitLabel: t('mesh.topology.fit'),
          resetLabel: t('mesh.topology.reset'),
        }}
      >
        <svg
          className="cxm-topology-svg"
          width={svgWidth}
          height={svgHeight}
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          role="img"
          aria-label={t('mesh.topology.canvasLabel')}
          data-mesh-topology-svg="true"
        >
          <defs>
            <marker
              id="cxm-arrow-end-primary"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--cx-primary, #3d4755)" />
            </marker>
            <marker
              id="cxm-arrow-end-muted"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--cx-muted, #8b949e)" />
            </marker>
            <marker
              id="cxm-arrow-end-warning"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--cx-warning, #ed7b2f)" />
            </marker>
          </defs>

          <g transform={`translate(${offsetX}, ${offsetY})`}>
            {/* Zone Isolation Hulls */}
            {layout.hulls.map(hull => (
              <g
                key={hull.zone.zoneId}
                className="cxm-topo-hull"
                data-mesh-topology-zone={hull.zone.zoneId}
                data-enclosed-nodes={hull.enclosedNodeIds.join(',')}
              >
                <rect
                  x={hull.x}
                  y={hull.y}
                  width={hull.width}
                  height={hull.height}
                  rx={14}
                  className="cxm-topo-hull-rect"
                />
                <g transform={`translate(${hull.x + 14}, ${hull.y + 10})`}>
                  <rect
                    x={0}
                    y={0}
                    width={zonePillWidth(hull.zone.zoneId)}
                    height={20}
                    rx={6}
                    className="cxm-topo-zone-pill"
                  />
                  <circle
                    cx={10}
                    cy={10}
                    r={3.5}
                    fill={hull.hasHealthyNode
                      ? 'var(--cx-success, #2ba471)'
                      : 'var(--cx-muted, #8b949e)'}
                  />
                  <text x={20} y={13.8} className="cxm-topo-zone-label">
                    {hull.zone.zoneId}
                  </text>
                </g>
              </g>
            ))}

            {/* Directed & Delegated Edges */}
            {layout.edges.map(edge => {
              const source = layout.nodeMap.get(edge.sourceNodeId)
              const target = layout.nodeMap.get(edge.targetNodeId)
              if (!source || !target) return null
              const x1 = source.x + NODE_W
              const y1 = source.y + NODE_H / 2
              const x2 = target.x
              const y2 = target.y + NODE_H / 2
              const dx = Math.max(36, Math.abs(x2 - x1) * 0.45)
              const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
              const midX = (x1 + x2) / 2
              const midY = (y1 + y2) / 2
              const isSelected = selection?.kind === 'edge' && selection.edgeId === edge.id
              const edgeDimmed = hasSearchFilter
                && !matchedNodeIds.has(edge.sourceNodeId)
                && !matchedNodeIds.has(edge.targetNodeId)

              const strokeColor = edge.isolationWall
                ? 'var(--cx-warning, #ed7b2f)'
                : edge.controlDirection === 'observe-only'
                ? 'var(--cx-muted, #8b949e)'
                : 'var(--cx-primary, #3d4755)'

              const markerEnd = edge.controlDirection === 'mutual' || edge.controlDirection === 'manage-outbound'
                ? (edge.isolationWall ? 'url(#cxm-arrow-end-warning)' : 'url(#cxm-arrow-end-primary)')
                : undefined
              const markerStart = edge.controlDirection === 'mutual' || edge.controlDirection === 'managed-inbound'
                ? (edge.isolationWall ? 'url(#cxm-arrow-end-warning)' : 'url(#cxm-arrow-end-primary)')
                : undefined

              const dashArray = edge.isolationWall
                ? '6 4'
                : edge.kind === 'delegated'
                ? '5 4'
                : edge.controlDirection === 'observe-only'
                ? '3 3'
                : undefined

              const carrierLabel = transportShortLabel(edge.transportKind, locale)
              const badgeText = edge.isolationWall
                ? `${edgeDirectionGlyph(edge.controlDirection)} ${carrierLabel} · ${t('mesh.topology.wallBadge')}`
                : edge.kind === 'delegated'
                ? `${edgeDirectionGlyph(edge.controlDirection)} ${carrierLabel} · ${t('mesh.topology.delegatedBadge')}`
                : `${edgeDirectionGlyph(edge.controlDirection)} ${carrierLabel}`
              const badgeWidth = estimateBadgeWidth(badgeText)

              return (
                <g
                  key={edge.id}
                  className="cxm-topo-edge"
                  role="button"
                  tabIndex={0}
                  aria-label={`${source.node.displayName} ${
                    edgeDirectionGlyph(edge.controlDirection)
                  } ${target.node.displayName} (${carrierLabel})`}
                  data-mesh-topology-edge={edge.id}
                  data-transport-kind={edge.transportKind}
                  data-isolation-wall={edge.isolationWall ? 'true' : 'false'}
                  data-edge-kind={edge.kind}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-search-dimmed={edgeDimmed ? 'true' : undefined}
                  onClick={() => onSelect({ kind: 'edge', edgeId: edge.id })}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      onSelect({ kind: 'edge', edgeId: edge.id })
                    }
                  }}
                >
                  <path d={d} className="cxm-topo-edge-hit" />
                  <path
                    d={d}
                    className="cxm-topo-edge-line"
                    stroke={strokeColor}
                    strokeWidth={isSelected ? 2.6 : 1.8}
                    strokeDasharray={dashArray}
                    markerStart={markerStart}
                    markerEnd={markerEnd}
                  />
                  <g transform={`translate(${midX - badgeWidth / 2}, ${midY - 10})`}>
                    <rect
                      x={0}
                      y={0}
                      width={badgeWidth}
                      height={20}
                      rx={10}
                      className="cxm-topo-edge-badge"
                      data-wall={edge.isolationWall ? 'true' : 'false'}
                      data-selected={isSelected ? 'true' : 'false'}
                    />
                    <text x={badgeWidth / 2} y={13.5} textAnchor="middle" className="cxm-topo-edge-badge-text">
                      {badgeText}
                    </text>
                  </g>
                </g>
              )
            })}

            {/* Node Cards */}
            {layout.nodes.map(({ node, x, y }) => {
              const isSelected = selection?.kind === 'node' && selection.nodeId === node.nodeId
              const isSearchMatch = hasSearchFilter && matchedNodeIds.has(node.nodeId)
              const isSearchDimmed = hasSearchFilter && !isSearchMatch
              const deviceLabel = t(deviceKindCopyKey(node.deviceKind))
              const subtitle = `${deviceLabel} · ${node.platform}`
              const trimmedName = node.displayName.length > 17
                ? `${node.displayName.slice(0, 16)}…`
                : node.displayName
              return (
                <g
                  key={node.nodeId}
                  transform={`translate(${x}, ${y})`}
                  className="cxm-topo-node"
                  role="button"
                  tabIndex={0}
                  aria-label={`${node.displayName} (${deviceLabel})`}
                  data-mesh-topology-node={node.nodeId}
                  data-device-kind={node.deviceKind}
                  data-self={node.isSelf ? 'true' : 'false'}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-search-match={isSearchMatch ? 'true' : undefined}
                  data-search-dimmed={isSearchDimmed ? 'true' : undefined}
                  onClick={() => onSelect({ kind: 'node', nodeId: node.nodeId })}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      onSelect({ kind: 'node', nodeId: node.nodeId })
                    }
                  }}
                >
                  {node.isSelf
                    ? (
                      <rect
                        x={-3}
                        y={-3}
                        width={NODE_W + 6}
                        height={NODE_H + 6}
                        rx={14}
                        className="cxm-topo-node-self-ring"
                      />
                    )
                    : null}
                  <rect
                    x={0}
                    y={0}
                    width={NODE_W}
                    height={NODE_H}
                    rx={12}
                    className="cxm-topo-node-card"
                    data-selected={isSelected || isSearchMatch ? 'true' : 'false'}
                  />
                  {/* Device Icon Seat */}
                  <rect x={11} y={13} width={32} height={32} rx={8} className="cxm-topo-node-icon-bg" />
                  <g transform="translate(17, 19)" className="cxm-topo-node-icon">
                    <DeviceGlyphSvg kind={node.deviceKind} />
                  </g>
                  {/* Online Status Dot */}
                  <circle
                    cx={NODE_W - 14}
                    cy={18}
                    r={4.2}
                    fill={healthColor(node.health)}
                  />
                  {/* Title & Subtitle */}
                  <text x={51} y={24} className="cxm-topo-node-title">
                    {trimmedName}
                  </text>
                  <text x={51} y={40} className="cxm-topo-node-subtitle">
                    {subtitle}
                  </text>
                  {/* Bottom Badges */}
                  {node.isSelf
                    ? (
                      <g transform="translate(51, 47)">
                        <rect x={0} y={0} width={36} height={16} rx={5} className="cxm-topo-mini-pill-primary" />
                        <text x={18} y={11.2} textAnchor="middle" className="cxm-topo-mini-pill-text-primary">
                          {t('mesh.topology.selfBadge')}
                        </text>
                      </g>
                    )
                    : null}
                  {node.sharedModelCount > 0
                    ? (
                      <g transform={`translate(${node.isSelf ? 92 : 51}, 47)`}>
                        <rect x={0} y={0} width={58} height={16} rx={5} className="cxm-topo-mini-pill-success" />
                        <text x={29} y={11.2} textAnchor="middle" className="cxm-topo-mini-pill-text-success">
                          {`${t('mesh.topology.modelsBadge')} ×${node.sharedModelCount}`}
                        </text>
                      </g>
                    )
                    : null}
                </g>
              )
            })}
          </g>
        </svg>
      </PanZoomCanvas>

      {/* Semantic Legend Bar */}
      <div className="cxm-topology-legend" aria-label={t('mesh.topology.title')}>
        <span className="cxm-legend-item">
          <span className="cxm-legend-swatch cxm-legend-swatch--mutual" />
          <span>{t('mesh.topology.legendMutual')}</span>
        </span>
        <span className="cxm-legend-item">
          <span className="cxm-legend-swatch cxm-legend-swatch--directed" />
          <span>{t('mesh.topology.legendDirected')}</span>
        </span>
        <span className="cxm-legend-item">
          <span className="cxm-legend-swatch cxm-legend-swatch--wall" />
          <span>{t('mesh.topology.legendWall')}</span>
        </span>
        <span className="cxm-legend-item">
          <span className="cxm-legend-swatch cxm-legend-swatch--delegated" />
          <span>{t('mesh.topology.legendDelegated')}</span>
        </span>
        {hasSearchFilter && matchedNodeIds.size === 0
          ? <span className="cxm-legend-status" data-mesh-topology-no-matches="true">{t('mesh.peers.noMatches')}</span>
          : null}
      </div>
    </div>
  )

  if (fullHeight) {
    return (
      <div className="cxm-topology-stage" data-mesh-topology-section="true">
        {canvasShell}
      </div>
    )
  }

  return (
    <section className="cxm-section" aria-labelledby="cxm-topology-heading" data-mesh-topology-section="true">
      <header className="cxm-section-head">
        <div className="cxm-section-heading">
          <h3 id="cxm-topology-heading" className="cxm-section-title">
            {t('mesh.topology.title')}
          </h3>
          <p className="cxm-section-subtitle">{t('mesh.topology.subtitle')}</p>
        </div>
        {canManage && onOpenAddDialog
          ? (
            <div className="cxm-section-actions">
              <Button
                size="small"
                theme="primary"
                data-mesh-topology-add-btn="true"
                onClick={onOpenAddDialog}
              >
                {t('mesh.topology.addNode')}
              </Button>
            </div>
          )
          : null}
      </header>
      {canvasShell}
    </section>
  )
}

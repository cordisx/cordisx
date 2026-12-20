import type { CordisXModelDescriptor, CordisXSessionSummary } from '../../../contracts.js'
import {
  isValidMeshNodeId,
  type MeshNodeDescriptor,
  type MeshStatusResponse,
  parseMeshProviderId,
} from '../../../mesh/protocol-v1.js'

export const CONVERSATION_SIDEBAR_FILTER_CONTRACT = 'cordisx.conversation-sidebar-filter/v1' as const
export const CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL =
  '__CORDISX_CONVERSATION_SIDEBAR_FILTER_REGISTRY_V1__' as const
export const CONVERSATION_SIDEBAR_FILTER_QUEUE_GLOBAL = '__CORDISX_CONVERSATION_SIDEBAR_FILTER_QUEUE_V1__' as const
export const CONVERSATION_SIDEBAR_FILTER_REGISTER_EVENT = 'cordisx:conversation-sidebar-filter-register' as const
export const MESH_DEVICE_SIDEBAR_FILTER_ID = 'mesh:device' as const

export type SidebarFilterLocale = 'zh-CN' | 'en'
export type SidebarFilterLocalizedText = string | ((locale: SidebarFilterLocale) => string)

export interface SidebarFilterOption {
  readonly value: string
  readonly label: string
  readonly group?: string
  readonly icon?: string
  readonly badge?: string
  readonly statusTone?: 'online' | 'offline' | 'degraded'
  readonly disabled?: boolean
}

export interface SidebarFilterRuntimeTargetLike {
  readonly model?: { readonly ref?: { readonly providerId?: string } }
  readonly providerId?: string
  readonly hostId?: string
}

export interface SidebarFilterCatalogContext {
  readonly locale: SidebarFilterLocale
  readonly sessions: readonly CordisXSessionSummary[]
  readonly models: readonly CordisXModelDescriptor[]
  readonly runtimeTargets: readonly SidebarFilterRuntimeTargetLike[]
  readonly searchTerm: string
}

export interface ConversationSidebarFilterContribution<TValue = unknown> {
  readonly id: string
  readonly label: SidebarFilterLocalizedText
  readonly icon?: string
  readonly order?: number
  readonly control: {
    readonly kind: 'multi-select'
    readonly placeholder?: SidebarFilterLocalizedText
    readonly allLabel?: SidebarFilterLocalizedText
    readonly maxVisibleChips?: number
  }
  readonly defaultValue: TValue
  readonly visible?: (ctx: SidebarFilterCatalogContext) => boolean
  readonly getOptions?: (ctx: SidebarFilterCatalogContext) => readonly SidebarFilterOption[]
  readonly subscribe?: (listener: () => void) => () => void
  readonly isActive?: (value: TValue) => boolean
  readonly formatActiveSummary?: (value: TValue, ctx: SidebarFilterCatalogContext) => string | undefined
  readonly matches: (session: CordisXSessionSummary, value: TValue, ctx: SidebarFilterCatalogContext) => boolean
  readonly toServerQuery?: (
    value: TValue,
    ctx: SidebarFilterCatalogContext,
  ) => { readonly providerIds?: readonly string[] }
}

export interface ConversationSidebarFilterRegistryV1 {
  readonly contract?: typeof CONVERSATION_SIDEBAR_FILTER_CONTRACT
  register(contribution: ConversationSidebarFilterContribution<unknown>): () => void
  unregister?(id: string): boolean
}

export interface MeshSidebarFilterStateSnapshot {
  readonly selfNodeId?: string
  readonly selfDisplayName?: string
  readonly peers: readonly MeshNodeDescriptor[]
}

export interface InstallMeshDeviceSidebarFilterOptions {
  readonly document?: Document
  readonly hostGlobal?: Record<string, unknown>
  readonly fetch?: typeof globalThis.fetch
  readonly pollIntervalMs?: number
  readonly initialStatus?: MeshStatusResponse | null
}

const DEFAULT_POLL_INTERVAL_MS = 30_000

function extractRemoteMeshNodeIdFromProvider(providerId: string | undefined): string | undefined {
  if (!providerId) return undefined
  return parseMeshProviderId(providerId)?.nodeId
}

export function resolveSessionMeshNodeId(
  session: Pick<CordisXSessionSummary, 'ref' | 'hostId'>,
  selfNodeId?: string,
): string | undefined {
  const fromProvider = extractRemoteMeshNodeIdFromProvider(session.ref?.providerId)
  if (fromProvider) return fromProvider
  if (typeof session.hostId === 'string' && isValidMeshNodeId(session.hostId) && session.hostId !== selfNodeId) {
    return session.hostId
  }
  return undefined
}

function collectContextMeshNodeIds(
  ctx: SidebarFilterCatalogContext | undefined,
  selfNodeId?: string,
): readonly string[] {
  if (!ctx) return []
  const ids = new Set<string>()
  for (const session of ctx.sessions ?? []) {
    const nodeId = resolveSessionMeshNodeId(session, selfNodeId)
    if (nodeId) ids.add(nodeId)
  }
  for (const model of ctx.models ?? []) {
    const fromProvider = extractRemoteMeshNodeIdFromProvider(model.ref?.providerId)
    if (fromProvider) ids.add(fromProvider)
    else if (typeof model.hostId === 'string' && isValidMeshNodeId(model.hostId) && model.hostId !== selfNodeId) {
      ids.add(model.hostId)
    }
  }
  for (const target of ctx.runtimeTargets ?? []) {
    const fromProvider = extractRemoteMeshNodeIdFromProvider(target.model?.ref?.providerId ?? target.providerId)
    if (fromProvider) ids.add(fromProvider)
    else if (typeof target.hostId === 'string' && isValidMeshNodeId(target.hostId) && target.hostId !== selfNodeId) {
      ids.add(target.hostId)
    }
  }
  return [...ids].sort()
}

function peerStatusTone(health: MeshNodeDescriptor['health']): 'online' | 'offline' | 'degraded' {
  if (health === 'offline') return 'offline'
  if (health === 'healthy') return 'online'
  return 'degraded'
}

function peerStatusBadge(health: MeshNodeDescriptor['health'], zh: boolean): string {
  if (health === 'offline') return zh ? '离线' : 'Offline'
  if (health === 'healthy') return zh ? '在线' : 'Online'
  return zh ? '降级' : 'Degraded'
}

function snapshotKey(snapshot: MeshSidebarFilterStateSnapshot): string {
  return JSON.stringify([
    snapshot.selfNodeId ?? '',
    snapshot.selfDisplayName ?? '',
    snapshot.peers.map(p => [p.nodeId, p.displayName, p.health]),
  ])
}

function toSnapshot(status: MeshStatusResponse | null | undefined): MeshSidebarFilterStateSnapshot {
  if (!status || !status.ok) return { peers: [] }
  const selfNodeId = typeof status.self?.nodeId === 'string' ? status.self.nodeId : undefined
  const selfDisplayName = typeof status.self?.displayName === 'string' && status.self.displayName.trim()
    ? status.self.displayName.trim()
    : undefined
  const peers = Array.isArray(status.peers)
    ? status.peers.filter(p => p && typeof p.nodeId === 'string' && p.nodeId !== selfNodeId)
    : []
  return {
    ...(selfNodeId ? { selfNodeId } : {}),
    ...(selfDisplayName ? { selfDisplayName } : {}),
    peers,
  }
}

export function createMeshDeviceSidebarFilterContribution(input: {
  readonly getSnapshot: () => MeshSidebarFilterStateSnapshot
  readonly subscribe: (listener: () => void) => () => void
}): ConversationSidebarFilterContribution<readonly string[]> {
  const getOptions = (ctx: SidebarFilterCatalogContext): readonly SidebarFilterOption[] => {
    const zh = ctx?.locale === 'zh-CN'
    const snapshot = input.getSnapshot()
    const options: SidebarFilterOption[] = [
      {
        value: 'local',
        label: snapshot.selfDisplayName
          ? (zh ? `本机 (${snapshot.selfDisplayName})` : `This device (${snapshot.selfDisplayName})`)
          : (zh ? '本机' : 'This device'),
        statusTone: 'online',
      },
    ]

    const seenNodeIds = new Set<string>()
    const sortedPeers = [...snapshot.peers].sort((left, right) => {
      const leftOnline = left.health === 'offline' ? 1 : 0
      const rightOnline = right.health === 'offline' ? 1 : 0
      if (leftOnline !== rightOnline) return leftOnline - rightOnline
      return (left.displayName || left.nodeId).localeCompare(right.displayName || right.nodeId)
    })

    for (const peer of sortedPeers) {
      seenNodeIds.add(peer.nodeId)
      options.push({
        value: `node:${peer.nodeId}`,
        label: peer.displayName?.trim() || peer.nodeId,
        statusTone: peerStatusTone(peer.health),
        badge: peerStatusBadge(peer.health, zh),
      })
    }

    for (const nodeId of collectContextMeshNodeIds(ctx, snapshot.selfNodeId)) {
      if (seenNodeIds.has(nodeId)) continue
      seenNodeIds.add(nodeId)
      options.push({
        value: `node:${nodeId}`,
        label: nodeId,
        statusTone: 'online',
        badge: zh ? '在线' : 'Online',
      })
    }

    return options
  }

  return {
    id: MESH_DEVICE_SIDEBAR_FILTER_ID,
    label: locale => (locale === 'zh-CN' ? '设备' : 'Device'),
    icon: 'host:network',
    order: 10,
    control: {
      kind: 'multi-select',
      placeholder: locale => (locale === 'zh-CN' ? '全部设备' : 'All devices'),
      allLabel: locale => (locale === 'zh-CN' ? '全部设备' : 'All devices'),
    },
    defaultValue: [],
    visible: ctx => {
      const snapshot = input.getSnapshot()
      if (snapshot.peers.length > 0) return true
      return collectContextMeshNodeIds(ctx, snapshot.selfNodeId).length > 0
    },
    getOptions,
    subscribe: input.subscribe,
    isActive: value => Array.isArray(value) && value.length > 0,
    formatActiveSummary: (value, ctx) => {
      if (!Array.isArray(value) || value.length === 0) return undefined
      const zh = ctx?.locale === 'zh-CN'
      const prefix = zh ? '设备' : 'Device'
      if (value.length === 1) {
        const selected = value[0]!
        const matched = getOptions(ctx).find(opt => opt.value === selected)
        const fallbackLabel = selected === 'local'
          ? (zh ? '本机' : 'This device')
          : selected.startsWith('node:')
          ? selected.slice('node:'.length)
          : selected
        return `${prefix}: ${matched?.label ?? fallbackLabel}`
      }
      return `${prefix}: ${zh ? `${value.length} 台` : `${value.length} devices`}`
    },
    matches: (session, value) => {
      if (!Array.isArray(value) || value.length === 0) return true
      const remoteNodeId = resolveSessionMeshNodeId(session, input.getSnapshot().selfNodeId)
      if (remoteNodeId) {
        return value.includes(`node:${remoteNodeId}`)
      }
      return value.includes('local')
    },
    toServerQuery: (value, ctx) => {
      if (!Array.isArray(value) || value.length === 0) return {}
      const selectedNodes = new Set<string>()
      let includeLocal = false
      for (const entry of value) {
        if (entry === 'local') {
          includeLocal = true
        } else if (typeof entry === 'string' && entry.startsWith('node:')) {
          const nodeId = entry.slice('node:'.length)
          if (nodeId) selectedNodes.add(nodeId)
        }
      }
      if (selectedNodes.size === 0 && !includeLocal) return {}
      const selfNodeId = input.getSnapshot().selfNodeId
      const matched = new Set<string>()
      const considerProvider = (providerId: string | undefined, hostId?: string) => {
        if (!providerId) return
        const parsed = parseMeshProviderId(providerId)
        const remoteNodeId = parsed?.nodeId
          ?? (typeof hostId === 'string' && isValidMeshNodeId(hostId) && hostId !== selfNodeId ? hostId : undefined)
        if (remoteNodeId) {
          if (selectedNodes.has(remoteNodeId)) matched.add(providerId)
        } else if (includeLocal) {
          matched.add(providerId)
        }
      }
      for (const model of ctx?.models ?? []) {
        considerProvider(model.ref?.providerId, model.hostId)
      }
      for (const target of ctx?.runtimeTargets ?? []) {
        considerProvider(target.model?.ref?.providerId ?? target.providerId, target.hostId)
      }
      for (const session of ctx?.sessions ?? []) {
        considerProvider(session.ref?.providerId, session.hostId)
      }
      return matched.size > 0 ? { providerIds: [...matched].sort() } : {}
    },
  }
}

function registerContributionOnBridge(
  hostGlobal: Record<string, unknown>,
  contribution: ConversationSidebarFilterContribution<unknown>,
): () => void {
  const registry = hostGlobal[CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL] as
    | ConversationSidebarFilterRegistryV1
    | undefined
  if (registry && typeof registry.register === 'function') {
    return registry.register(contribution)
  }

  const existingQueue = hostGlobal[CONVERSATION_SIDEBAR_FILTER_QUEUE_GLOBAL]
  const queue: ConversationSidebarFilterContribution<unknown>[] = Array.isArray(existingQueue)
    ? existingQueue as ConversationSidebarFilterContribution<unknown>[]
    : []
  if (!Array.isArray(existingQueue)) {
    hostGlobal[CONVERSATION_SIDEBAR_FILTER_QUEUE_GLOBAL] = queue
  }
  const existingIndex = queue.findIndex(item => item?.id === contribution.id)
  if (existingIndex >= 0) queue.splice(existingIndex, 1)
  queue.push(contribution)

  const EventCtor = (hostGlobal.CustomEvent as typeof CustomEvent | undefined)
    ?? (typeof CustomEvent === 'function' ? CustomEvent : undefined)
  const dispatchEvent = hostGlobal.dispatchEvent as ((event: Event) => boolean) | undefined
  if (typeof EventCtor === 'function' && typeof dispatchEvent === 'function') {
    try {
      dispatchEvent.call(
        hostGlobal,
        new EventCtor(CONVERSATION_SIDEBAR_FILTER_REGISTER_EVENT, {
          detail: { contribution },
        }),
      )
    } catch {
      // Synthetic globals in non-DOM test environments may reject CustomEvent dispatch.
    }
  }

  return () => {
    const activeRegistry = hostGlobal[CONVERSATION_SIDEBAR_FILTER_REGISTRY_GLOBAL] as
      | ConversationSidebarFilterRegistryV1
      | undefined
    if (activeRegistry && typeof activeRegistry.unregister === 'function') {
      activeRegistry.unregister(contribution.id)
    }
    const currentQueue = hostGlobal[CONVERSATION_SIDEBAR_FILTER_QUEUE_GLOBAL]
    if (Array.isArray(currentQueue)) {
      const idx = currentQueue.indexOf(contribution)
      if (idx >= 0) currentQueue.splice(idx, 1)
    }
  }
}

/**
 * Registers the Host Mesh `mesh:device` filter contribution into the public
 * `cordisx.conversation-sidebar-filter/v1` bridge and keeps its peer catalog
 * synchronized with `/api/mesh/status` via lightweight SWR revalidation + polling.
 */
export function installMeshDeviceSidebarFilter(options: InstallMeshDeviceSidebarFilterOptions = {}): () => void {
  const doc = options.document
  const view = doc?.defaultView ?? undefined
  const hostGlobal = options.hostGlobal ?? ((view ?? globalThis) as unknown as Record<string, unknown>)
  const fetchFn = options.fetch ?? (typeof view?.fetch === 'function'
    ? view.fetch.bind(view)
    : typeof globalThis.fetch === 'function'
    ? globalThis.fetch.bind(globalThis)
    : undefined)
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS

  let snapshot = toSnapshot(options.initialStatus)
  let lastKey = snapshotKey(snapshot)
  let disposed = false
  let activeAbort: AbortController | undefined
  const listeners = new Set<() => void>()

  const notifyListeners = () => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors so all sidebar observers stay healthy.
      }
    }
  }

  const updateSnapshot = (next: MeshSidebarFilterStateSnapshot) => {
    const nextKey = snapshotKey(next)
    if (nextKey === lastKey) return
    snapshot = next
    lastKey = nextKey
    notifyListeners()
  }

  const isGuestShareDocument = (): boolean => {
    try {
      return Boolean(view?.location?.pathname?.startsWith('/s/'))
    } catch {
      return false
    }
  }

  const refresh = async (): Promise<void> => {
    if (disposed || !fetchFn || isGuestShareDocument()) return
    activeAbort?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    activeAbort = controller
    try {
      const res = await fetchFn('/api/mesh/status', {
        credentials: 'same-origin',
        ...(controller ? { signal: controller.signal } : {}),
      })
      if (disposed || !res.ok) return
      const data = await res.json() as MeshStatusResponse
      if (disposed) return
      updateSnapshot(toSnapshot(data))
    } catch {
      // Silent best-effort refresh when Mesh API is unavailable or aborted.
    } finally {
      if (activeAbort === controller) activeAbort = undefined
    }
  }

  const contribution = createMeshDeviceSidebarFilterContribution({
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  })

  const unregister = registerContributionOnBridge(
    hostGlobal,
    contribution as ConversationSidebarFilterContribution<unknown>,
  )

  const handleRevalidate = () => {
    if (disposed) return
    if (doc?.visibilityState === 'hidden') return
    void refresh()
  }

  view?.addEventListener('focus', handleRevalidate)
  doc?.addEventListener('visibilitychange', handleRevalidate)

  const timer = pollIntervalMs > 0
    ? (view ? view.setInterval(handleRevalidate, pollIntervalMs) : setInterval(handleRevalidate, pollIntervalMs))
    : undefined
  if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref()
  }

  if (options.initialStatus === undefined) {
    void refresh()
  }

  return () => {
    if (disposed) return
    disposed = true
    activeAbort?.abort()
    activeAbort = undefined
    if (timer !== undefined) {
      if (view) view.clearInterval(timer as number)
      else clearInterval(timer)
    }
    view?.removeEventListener('focus', handleRevalidate)
    doc?.removeEventListener('visibilitychange', handleRevalidate)
    listeners.clear()
    unregister()
  }
}

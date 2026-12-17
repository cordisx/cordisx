import { extractScreenshotDataUrl, parseCuaWindowState, parseRawBounds } from './ax-hit-test.js'
import { type FilterableCuaWindowEntry, filterUserDesktopWindows } from './window-filter.js'
import {
  canInteractDesktopCua,
  type CuaAppInfo,
  type CuaBounds,
  type CuaCapabilityAccessLevel,
  type CuaDisplayInfo,
  type CuaMeshNodeSummary,
  type CuaScrollDirection,
  type CuaWindowInfo,
  type CuaWindowSnapshot,
  DESKTOP_CUA_CAPABILITY_ID,
  normalizeCuaAccessLevel,
  type PaneActivityEventPayload,
} from './types.js'

export interface DesktopCuaInvokeOptions {
  readonly zoneId?: string | undefined
  readonly viaNodeId?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
}

export interface DesktopCuaClickInput {
  readonly pid?: number | undefined
  readonly windowId?: number | undefined
  readonly scope?: 'window' | 'desktop' | undefined
  readonly elementIndex?: number | undefined
  readonly x?: number | undefined
  readonly y?: number | undefined
  readonly button?: 'left' | 'right' | 'middle' | undefined
  readonly modifier?: readonly string[] | undefined
}

export interface DesktopCuaScrollInput {
  readonly pid: number
  readonly windowId: number
  readonly direction: CuaScrollDirection
  readonly amount?: number | undefined
  readonly elementIndex?: number | undefined
  readonly x?: number | undefined
  readonly y?: number | undefined
}

export interface DesktopCuaTypeTextInput {
  readonly pid: number
  readonly windowId: number
  readonly text: string
  readonly elementIndex?: number | undefined
  readonly x?: number | undefined
  readonly y?: number | undefined
}

export interface DesktopCuaPressKeyInput {
  readonly pid: number
  readonly windowId: number
  readonly key: string
  readonly modifiers?: readonly string[] | undefined
  readonly elementIndex?: number | undefined
  readonly x?: number | undefined
  readonly y?: number | undefined
}

export interface DesktopCuaPaneClient {
  listMeshCuaNodes(signal?: AbortSignal): Promise<readonly CuaMeshNodeSummary[]>
  listApps(nodeId: string, options?: DesktopCuaInvokeOptions): Promise<readonly CuaAppInfo[]>
  listWindows(
    nodeId: string,
    input?: {
      readonly pid?: number | undefined
      readonly scope?: string | undefined
      readonly includeSystemWindows?: boolean | undefined
    },
    options?: DesktopCuaInvokeOptions,
  ): Promise<readonly CuaWindowInfo[]>
  listDisplays?(nodeId: string, options?: DesktopCuaInvokeOptions): Promise<readonly CuaDisplayInfo[]>
  getDesktopState?(
    nodeId: string,
    input?: {
      readonly displayId?: string | undefined
      readonly displayIndex?: number | undefined
      readonly thumbnail?: boolean | undefined
      readonly maxWidth?: number | undefined
      readonly fallbackBounds?: CuaBounds | undefined
    },
    options?: DesktopCuaInvokeOptions,
  ): Promise<CuaWindowSnapshot>
  getWindowThumbnail?(
    nodeId: string,
    input: { readonly pid: number; readonly windowId: number; readonly maxWidth?: number | undefined },
    options?: DesktopCuaInvokeOptions,
  ): Promise<string | undefined>
  getAppIcons?(
    nodeId: string,
    apps: readonly { readonly name: string; readonly launchPath?: string | undefined }[],
    options?: DesktopCuaInvokeOptions,
  ): Promise<Readonly<Record<string, string>>>
  getWindowState(
    nodeId: string,
    input: {
      readonly pid: number
      readonly windowId: number
      readonly includeScreenshot?: boolean | undefined
      readonly fallbackWindowBounds?: CuaWindowInfo['bounds'] | undefined
    },
    options?: DesktopCuaInvokeOptions,
  ): Promise<CuaWindowSnapshot>
  screenshot(
    nodeId: string,
    input: { readonly pid: number; readonly windowId: number },
    options?: DesktopCuaInvokeOptions,
  ): Promise<string | undefined>
  click(
    nodeId: string,
    input: DesktopCuaClickInput,
    accessLevel: CuaCapabilityAccessLevel,
    options?: DesktopCuaInvokeOptions,
  ): Promise<unknown>
  doubleClick(
    nodeId: string,
    input: DesktopCuaClickInput,
    accessLevel: CuaCapabilityAccessLevel,
    options?: DesktopCuaInvokeOptions,
  ): Promise<unknown>
  scroll(
    nodeId: string,
    input: DesktopCuaScrollInput,
    accessLevel: CuaCapabilityAccessLevel,
    options?: DesktopCuaInvokeOptions,
  ): Promise<unknown>
  typeText(
    nodeId: string,
    input: DesktopCuaTypeTextInput,
    accessLevel: CuaCapabilityAccessLevel,
    options?: DesktopCuaInvokeOptions,
  ): Promise<unknown>
  pressKey(
    nodeId: string,
    input: DesktopCuaPressKeyInput,
    accessLevel: CuaCapabilityAccessLevel,
    options?: DesktopCuaInvokeOptions,
  ): Promise<unknown>
  reportActivityEvent?(event: PaneActivityEventPayload): void
}

export interface CreateDesktopCuaPaneClientOptions {
  readonly baseUrl?: string | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly now?: (() => number) | undefined
}

interface RawMeshNodeRecord {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health?: CuaMeshNodeSummary['health'] | undefined
  readonly zoneId?: string | undefined
  readonly viaNodeId?: string | undefined
  readonly cachedCua?: {
    readonly available: boolean
    readonly accessLevel: CuaCapabilityAccessLevel
    readonly version?: string | undefined
  } | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseDescriptorNode(raw: unknown, isSelf: boolean): RawMeshNodeRecord | undefined {
  if (!isRecord(raw)) return undefined
  const nodeId = asString(raw.nodeId ?? raw.id)
  if (!nodeId) return undefined
  const displayName = asString(raw.displayName ?? raw.name) ?? nodeId
  const healthRaw = asString(raw.health)
  const health = healthRaw === 'healthy'
      || healthRaw === 'degraded'
      || healthRaw === 'draining'
      || healthRaw === 'reconciling'
      || healthRaw === 'offline'
    ? healthRaw
    : undefined
  const zoneId = asString(raw.zoneId)
  const tags = isRecord(raw.tags) ? raw.tags : undefined
  const viaNodeId = asString(raw.viaNodeId ?? tags?.viaNodeId)

  let cachedCua: RawMeshNodeRecord['cachedCua']
  const caps = isRecord(raw.capabilities) ? raw.capabilities : undefined
  const deviceCaps = Array.isArray(caps?.deviceCapabilities) ? caps.deviceCapabilities : []
  for (const item of deviceCaps) {
    if (!isRecord(item) || item.id !== DESKTOP_CUA_CAPABILITY_ID) continue
    const accessLevel = normalizeCuaAccessLevel(item.accessLevel)
    cachedCua = {
      available: Boolean(item.available),
      accessLevel: item.enabled === false ? 'disabled' : accessLevel,
      version: asString(item.version),
    }
    break
  }

  return {
    nodeId,
    displayName,
    isSelf: typeof raw.isSelf === 'boolean' ? raw.isSelf : isSelf,
    health,
    zoneId,
    viaNodeId,
    cachedCua,
  }
}

function extractNodesFromListResponse(payload: unknown): RawMeshNodeRecord[] {
  if (!isRecord(payload)) return []
  const byId = new Map<string, RawMeshNodeRecord>()

  const selfNode = parseDescriptorNode(payload.self, true)
  if (selfNode) byId.set(selfNode.nodeId, selfNode)

  const peers = Array.isArray(payload.peers) ? payload.peers : []
  for (const peer of peers) {
    const parsed = parseDescriptorNode(peer, false)
    if (parsed && !byId.has(parsed.nodeId)) {
      byId.set(parsed.nodeId, parsed)
    }
  }

  const nodes = Array.isArray(payload.nodes) ? payload.nodes : []
  for (const node of nodes) {
    const isSelf = isRecord(node) && typeof node.isSelf === 'boolean'
      ? node.isSelf
      : Boolean(selfNode && isRecord(node) && node.nodeId === selfNode.nodeId)
    const parsed = parseDescriptorNode(node, isSelf)
    if (parsed && !byId.has(parsed.nodeId)) {
      byId.set(parsed.nodeId, parsed)
    }
  }

  return [...byId.values()]
}

function parseAppsPayload(data: unknown): CuaAppInfo[] {
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.apps)
    ? data.apps
    : isRecord(data) && isRecord(data.structuredContent) && Array.isArray(data.structuredContent.apps)
    ? data.structuredContent.apps
    : []

  const apps: CuaAppInfo[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const pid = asNumber(item.pid) ?? 0
    const name = asString(item.name ?? item.app_name ?? item.appName ?? item.bundle_id)
    if (!name) continue
    apps.push({
      pid,
      name,
      bundleId: asString(item.bundle_id ?? item.bundleId),
      launchPath: asString(item.launch_path ?? item.launchPath),
      running: typeof item.running === 'boolean' ? item.running : pid > 0,
      active: typeof item.active === 'boolean' ? item.active : undefined,
    })
  }
  return apps
}

function parseDisplaysPayload(data: unknown): CuaDisplayInfo[] {
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.displays)
    ? data.displays
    : []

  const displays: CuaDisplayInfo[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const width = asNumber(item.width)
    const height = asNumber(item.height)
    if (!width || !height || width <= 0 || height <= 0) continue
    const index = asNumber(item.index) ?? (displays.length + 1)
    const displayId = asString(item.displayId ?? item.display_id ?? item.id) ?? String(index)
    const name = asString(item.name) ?? (index === 1 ? 'Main Display' : `Display ${index}`)
    const scaleFactor = asNumber(item.scaleFactor ?? item.scale_factor) ?? 1
    displays.push({
      displayId,
      index,
      name,
      width: Math.round(width),
      height: Math.round(height),
      ...(asNumber(item.pixelWidth ?? item.pixel_width) !== undefined
        ? { pixelWidth: Math.round(asNumber(item.pixelWidth ?? item.pixel_width)!) }
        : {}),
      ...(asNumber(item.pixelHeight ?? item.pixel_height) !== undefined
        ? { pixelHeight: Math.round(asNumber(item.pixelHeight ?? item.pixel_height)!) }
        : {}),
      scaleFactor,
      isMain: typeof item.isMain === 'boolean' ? item.isMain : index === 1,
      ...(typeof item.isBuiltIn === 'boolean' ? { isBuiltIn: item.isBuiltIn } : {}),
    })
  }
  return displays
}

function parseWindowsPayload(
  data: unknown,
  options: { readonly includeSystemWindows?: boolean | undefined } = {},
): CuaWindowInfo[] {
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.windows)
    ? data.windows
    : isRecord(data) && isRecord(data.structuredContent) && Array.isArray(data.structuredContent.windows)
    ? data.structuredContent.windows
    : []

  const entries: FilterableCuaWindowEntry[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const windowId = asNumber(item.window_id ?? item.windowId ?? item.id)
    const pid = asNumber(item.pid)
    if (windowId === undefined || pid === undefined || windowId <= 0 || pid <= 0) continue
    const appName = asString(item.app_name ?? item.appName ?? item.owner_name ?? item.app) ?? `PID ${pid}`
    const title = asString(item.title ?? item.name) ?? ''
    const bounds = parseRawBounds(item.bounds ?? item.frame)
    entries.push({
      info: {
        windowId,
        pid,
        appName,
        title,
        ...(bounds ? { bounds } : {}),
        ...(asNumber(item.z_index ?? item.zIndex) !== undefined
          ? { zIndex: asNumber(item.z_index ?? item.zIndex) }
          : {}),
        ...(typeof item.is_on_screen === 'boolean' ? { isOnScreen: item.is_on_screen } : {}),
        ...(typeof item.on_current_space === 'boolean' ? { onCurrentSpace: item.on_current_space } : {}),
      },
      layer: asNumber(item.layer ?? item.window_layer ?? item.windowLayer),
      alpha: asNumber(item.alpha ?? item.opacity),
    })
  }
  return filterUserDesktopWindows(entries, options)
}

/** Fail-closed client-side guard before invoking write/interaction `desktop-cua` actions. */
export function assertInteractAuthorized(accessLevel: CuaCapabilityAccessLevel, action: string): void {
  if (!canInteractDesktopCua(accessLevel)) {
    throw new Error(
      `Desktop CUA action "${action}" requires "interact" access level (current policy: "${accessLevel}")`,
    )
  }
}

/**
 * Build background-only target addressing parameters compatible with `DesktopCuaCapabilityAdapter`.
 * Never combines `element_index` with `(x, y)`, and ALWAYS enforces `delivery_mode: 'background'`.
 */
function buildTargetParams(input: {
  readonly pid?: number | undefined
  readonly windowId?: number | undefined
  readonly scope?: 'window' | 'desktop' | undefined
  readonly elementIndex?: number | undefined
  readonly x?: number | undefined
  readonly y?: number | undefined
}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    ...(input.pid !== undefined ? { pid: input.pid } : {}),
    ...(input.windowId !== undefined ? { window_id: input.windowId } : {}),
    ...(input.scope === 'desktop' ? { scope: 'desktop' } : {}),
    delivery_mode: 'background',
  }
  if (input.elementIndex !== undefined) {
    base.element_index = input.elementIndex
  } else if (input.x !== undefined && input.y !== undefined) {
    base.x = Math.round(input.x)
    base.y = Math.round(input.y)
  }
  return base
}

/**
 * Create a Mesh-backed client for `@cordisx/plugin-desktop-cua`.
 * Reuses existing authenticated Mesh capability endpoints exclusively (zero local `cua-driver` spawning).
 */
export function createDesktopCuaPaneClient(
  options: CreateDesktopCuaPaneClientOptions = {},
): DesktopCuaPaneClient {
  const base = (options.baseUrl ?? '').replace(/\/+$/u, '')
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const now = options.now ?? Date.now

  async function requestJson<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T }> {
    const res = await fetchFn(`${base}${url}`, {
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
      ...init,
    })
    const data = (await res.json().catch(() => ({}))) as T
    return { ok: res.ok, status: res.status, data }
  }

  async function invokeCapability(
    nodeId: string,
    action: string,
    params: Readonly<Record<string, unknown>>,
    invokeOptions?: DesktopCuaInvokeOptions,
  ): Promise<unknown> {
    const body: Record<string, unknown> = {
      action,
      params,
      ...(invokeOptions?.zoneId ? { zoneId: invokeOptions.zoneId } : {}),
      ...(invokeOptions?.viaNodeId ? { viaNodeId: invokeOptions.viaNodeId } : {}),
      ...(invokeOptions?.timeoutMs !== undefined ? { timeoutMs: invokeOptions.timeoutMs } : {}),
    }
    const res = await requestJson<{
      readonly ok?: boolean
      readonly error?: string
      readonly message?: string
      readonly reason?: string
      readonly result?: {
        readonly ok?: boolean
        readonly data?: unknown
        readonly errorCode?: string
        readonly errorMessage?: string
      }
    }>(
      `/api/mesh/nodes/${encodeURIComponent(nodeId)}/capabilities/${DESKTOP_CUA_CAPABILITY_ID}/invoke`,
      {
        method: 'POST',
        body: JSON.stringify(body),
        ...(invokeOptions?.signal ? { signal: invokeOptions.signal } : {}),
      },
    )

    if (!res.ok || !res.data.ok) {
      throw new Error(res.data.message ?? res.data.reason ?? res.data.error ?? `HTTP ${res.status}`)
    }
    const inner = res.data.result
    if (!inner || !inner.ok) {
      throw new Error(inner?.errorMessage ?? inner?.errorCode ?? `Desktop CUA "${action}" failed`)
    }
    return inner.data
  }

  return {
    async listMeshCuaNodes(signal) {
      let rawNodes: RawMeshNodeRecord[] = []

      const nodesRes = await requestJson<unknown>('/api/mesh/nodes', {
        method: 'GET',
        ...(signal ? { signal } : {}),
      })
      if (nodesRes.ok) {
        rawNodes = extractNodesFromListResponse(nodesRes.data)
      }
      if (rawNodes.length === 0 && (nodesRes.status === 404 || nodesRes.status === 405)) {
        const statusRes = await requestJson<unknown>('/api/mesh/status', {
          method: 'GET',
          ...(signal ? { signal } : {}),
        })
        if (statusRes.ok) {
          rawNodes = extractNodesFromListResponse(statusRes.data)
        }
      }
      if (rawNodes.length === 0) {
        // Minimal self-only fallback when mesh status endpoint is unavailable.
        rawNodes = [{ nodeId: 'self', displayName: '本机节点', isSelf: true }]
      }

      const summaries = await Promise.all(
        rawNodes.map(async (node): Promise<CuaMeshNodeSummary | undefined> => {
          const query = new URLSearchParams()
          if (node.zoneId) query.set('zoneId', node.zoneId)
          if (node.viaNodeId) query.set('viaNodeId', node.viaNodeId)
          const qs = query.toString() ? `?${query.toString()}` : ''

          try {
            const capRes = await requestJson<{
              readonly ok?: boolean
              readonly nodeId?: string
              readonly displayName?: string
              readonly isSelf?: boolean
              readonly zoneId?: string
              readonly cached?: boolean
              readonly offline?: boolean
              readonly capabilities?: readonly {
                readonly descriptor?: {
                  readonly id?: string
                  readonly available?: boolean
                  readonly version?: string
                  readonly unavailableReason?: string
                }
                readonly policy?: {
                  readonly enabled?: boolean
                  readonly accessLevel?: string
                }
                readonly effectiveAccessLevel?: string
              }[]
            }>(`/api/mesh/nodes/${encodeURIComponent(node.nodeId)}/capabilities${qs}`, {
              method: 'GET',
              ...(signal ? { signal } : {}),
            })

            if (capRes.ok && capRes.data.ok && Array.isArray(capRes.data.capabilities)) {
              const cuaEntry = capRes.data.capabilities.find(
                item => item.descriptor?.id === DESKTOP_CUA_CAPABILITY_ID,
              )
              if (!cuaEntry?.descriptor) {
                return undefined
              }
              const effectiveLevel = normalizeCuaAccessLevel(
                cuaEntry.effectiveAccessLevel
                  ?? (cuaEntry.policy?.enabled === false ? 'disabled' : cuaEntry.policy?.accessLevel),
              )
              return {
                nodeId: capRes.data.nodeId ?? node.nodeId,
                displayName: capRes.data.displayName ?? node.displayName,
                isSelf: typeof capRes.data.isSelf === 'boolean' ? capRes.data.isSelf : node.isSelf,
                health: node.health,
                zoneId: capRes.data.zoneId ?? node.zoneId,
                viaNodeId: node.viaNodeId,
                available: Boolean(cuaEntry.descriptor.available),
                accessLevel: effectiveLevel,
                version: cuaEntry.descriptor.version,
                unavailableReason: cuaEntry.descriptor.unavailableReason,
                offline: capRes.data.offline,
                cached: capRes.data.cached,
              }
            }
          } catch {
            // Fall through to cached gossip summary when present.
          }

          if (node.cachedCua) {
            return {
              nodeId: node.nodeId,
              displayName: node.displayName,
              isSelf: node.isSelf,
              health: node.health,
              zoneId: node.zoneId,
              viaNodeId: node.viaNodeId,
              available: node.cachedCua.available,
              accessLevel: node.cachedCua.accessLevel,
              version: node.cachedCua.version,
              cached: true,
              offline: node.health === 'offline',
            }
          }
          return undefined
        }),
      )

      return summaries
        .filter((item): item is CuaMeshNodeSummary => item !== undefined)
        .sort((a, b) => {
          if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
          return a.displayName.localeCompare(b.displayName)
        })
    },

    async listApps(nodeId, invokeOptions) {
      const data = await invokeCapability(nodeId, 'list_apps', {}, invokeOptions)
      return parseAppsPayload(data)
    },

    async listWindows(nodeId, input = {}, invokeOptions) {
      const params: Record<string, unknown> = {
        ...(input.pid !== undefined ? { pid: input.pid } : {}),
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.includeSystemWindows === true ? { include_system_windows: true } : {}),
      }
      const data = await invokeCapability(nodeId, 'list_windows', params, invokeOptions)
      return parseWindowsPayload(data, { includeSystemWindows: input.includeSystemWindows })
    },

    async listDisplays(nodeId, invokeOptions) {
      const data = await invokeCapability(nodeId, 'list-displays', {}, invokeOptions)
      return parseDisplaysPayload(data)
    },

    async getDesktopState(nodeId, input = {}, invokeOptions) {
      const data = await invokeCapability(
        nodeId,
        'desktop-snapshot',
        {
          ...(input.displayId ? { display_id: input.displayId } : {}),
          ...(input.displayIndex !== undefined ? { display_index: input.displayIndex } : {}),
          ...(input.thumbnail !== undefined ? { thumbnail: input.thumbnail } : {}),
          ...(input.maxWidth !== undefined ? { max_width: input.maxWidth } : {}),
        },
        invokeOptions,
      )
      return parseCuaWindowState(data, {
        pid: 0,
        windowId: 0,
        fallbackWindowBounds: input.fallbackBounds,
        nowMs: now(),
      })
    },

    async getWindowThumbnail(nodeId, input, invokeOptions) {
      const data = await invokeCapability(
        nodeId,
        'window-thumbnail',
        {
          pid: input.pid,
          window_id: input.windowId,
          ...(input.maxWidth !== undefined ? { max_width: input.maxWidth } : {}),
        },
        invokeOptions,
      )
      if (
        isRecord(data) && typeof data.thumbnailDataUrl === 'string' && data.thumbnailDataUrl.startsWith('data:image/')
      ) {
        return data.thumbnailDataUrl
      }
      return extractScreenshotDataUrl(data)
    },

    async getAppIcons(nodeId, apps, invokeOptions) {
      if (apps.length === 0) return {}
      const data = await invokeCapability(nodeId, 'app-icons', { apps: apps.slice(0, 32) }, invokeOptions)
      if (!isRecord(data) || !isRecord(data.icons)) return {}
      const icons: Record<string, string> = {}
      for (const [key, val] of Object.entries(data.icons)) {
        if (typeof val === 'string' && val.startsWith('data:image/')) {
          icons[key] = val
        }
      }
      return icons
    },

    async getWindowState(nodeId, input, invokeOptions) {
      const includeScreenshot = input.includeScreenshot ?? true
      const data = await invokeCapability(
        nodeId,
        'get_window_state',
        {
          pid: input.pid,
          window_id: input.windowId,
          include_screenshot: includeScreenshot,
        },
        invokeOptions,
      )
      const snapshot = parseCuaWindowState(data, {
        pid: input.pid,
        windowId: input.windowId,
        fallbackWindowBounds: input.fallbackWindowBounds,
        nowMs: now(),
      })

      if (includeScreenshot && !snapshot.screenshotDataUrl) {
        const fallbackUrl = await this.screenshot(
          nodeId,
          { pid: input.pid, windowId: input.windowId },
          invokeOptions,
        ).catch(() => undefined)
        if (fallbackUrl) {
          return { ...snapshot, screenshotDataUrl: fallbackUrl }
        }
      }
      return snapshot
    },

    async screenshot(nodeId, input, invokeOptions) {
      const data = await invokeCapability(
        nodeId,
        'screenshot',
        { pid: input.pid, window_id: input.windowId },
        invokeOptions,
      )
      return extractScreenshotDataUrl(data)
    },

    async click(nodeId, input, accessLevel, invokeOptions) {
      assertInteractAuthorized(accessLevel, 'click')
      const params: Record<string, unknown> = {
        ...buildTargetParams(input),
        ...(input.button ? { button: input.button } : {}),
        ...(input.modifier && input.modifier.length > 0 ? { modifier: input.modifier } : {}),
      }
      return await invokeCapability(nodeId, 'click', params, invokeOptions)
    },

    async doubleClick(nodeId, input, accessLevel, invokeOptions) {
      assertInteractAuthorized(accessLevel, 'double_click')
      return await invokeCapability(nodeId, 'double_click', buildTargetParams(input), invokeOptions)
    },

    async scroll(nodeId, input, accessLevel, invokeOptions) {
      assertInteractAuthorized(accessLevel, 'scroll')
      const params: Record<string, unknown> = {
        ...buildTargetParams(input),
        direction: input.direction,
        ...(input.amount !== undefined ? { amount: input.amount } : {}),
      }
      return await invokeCapability(nodeId, 'scroll', params, invokeOptions)
    },

    async typeText(nodeId, input, accessLevel, invokeOptions) {
      assertInteractAuthorized(accessLevel, 'type_text')
      const params: Record<string, unknown> = {
        ...buildTargetParams(input),
        text: input.text,
      }
      return await invokeCapability(nodeId, 'type_text', params, invokeOptions)
    },

    async pressKey(nodeId, input, accessLevel, invokeOptions) {
      assertInteractAuthorized(accessLevel, 'press_key')
      const params: Record<string, unknown> = {
        ...buildTargetParams(input),
        key: input.key,
        ...(input.modifiers && input.modifiers.length > 0 ? { modifiers: input.modifiers } : {}),
      }
      return await invokeCapability(nodeId, 'press_key', params, invokeOptions)
    },

    reportActivityEvent(event) {
      void fetchFn(`${base}/api/pane-observability/events`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(event),
      }).catch(() => {
        // Best-effort fire-and-forget telemetry; silently ignore 404/network failures.
      })
    },
  }
}

export interface AdaptiveFramePollerOptions {
  /** Fast burst cadence right after window switch or user interaction (default: 500ms). */
  readonly burstIntervalMs?: number | undefined
  /** Calm background cadence when idle (default: 2500ms). */
  readonly idleIntervalMs?: number | undefined
  /** Number of burst ticks before relaxing to idle cadence (default: 3). */
  readonly burstTicks?: number | undefined
  /** Callback executed on every active tick. */
  readonly onTick: (signal: AbortSignal) => Promise<void> | void
  /** Optional Document-like object for `visibilitychange` pause/resume. */
  readonly doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | undefined
}

export interface AdaptiveFramePoller {
  start(): void
  stop(): void
  setActive(active: boolean): void
  triggerBurst(immediate?: boolean): void
  isPaused(): boolean
  getCurrentIntervalMs(): number
}

/**
 * Adaptive frame polling controller:
 * - Fast burst (~500ms) after window switches or light interactions.
 * - Relaxes automatically to calm idle polling (~2500ms).
 * - Automatically pauses when `document.visibilityState === 'hidden'` or pane is inactive,
 *   and immediately resumes with a fresh burst when visible/active again.
 */
export function createAdaptiveFramePoller(options: AdaptiveFramePollerOptions): AdaptiveFramePoller {
  const burstIntervalMs = Math.max(200, options.burstIntervalMs ?? 500)
  const idleIntervalMs = Math.max(burstIntervalMs, options.idleIntervalMs ?? 2500)
  const burstTicksTotal = Math.max(1, options.burstTicks ?? 3)
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined)

  let started = false
  let active = true
  let inFlight = false
  let burstRemaining = burstTicksTotal
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortController: AbortController | undefined

  const isDocHidden = () => doc?.visibilityState === 'hidden'
  const isPaused = () => !started || !active || isDocHidden()
  const getCurrentIntervalMs = () => (burstRemaining > 0 ? burstIntervalMs : idleIntervalMs)

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const scheduleNext = (delayMs?: number) => {
    clearTimer()
    if (isPaused()) return
    const waitMs = delayMs ?? getCurrentIntervalMs()
    timer = setTimeout(() => {
      timer = undefined
      void runTick()
    }, waitMs)
  }

  const runTick = async () => {
    if (isPaused() || inFlight) return
    inFlight = true
    const controller = new AbortController()
    abortController = controller
    try {
      await options.onTick(controller.signal)
    } catch {
      // Errors are surfaced by the caller's onTick handler; keep poller resilient.
    } finally {
      if (abortController === controller) {
        abortController = undefined
      }
      inFlight = false
      if (burstRemaining > 0) {
        burstRemaining -= 1
      }
      if (!isPaused()) {
        scheduleNext()
      }
    }
  }

  const onVisibilityChange = () => {
    if (isPaused()) {
      clearTimer()
      abortController?.abort()
    } else {
      burstRemaining = burstTicksTotal
      void runTick()
    }
  }

  return {
    start() {
      if (started) return
      started = true
      burstRemaining = burstTicksTotal
      doc?.addEventListener('visibilitychange', onVisibilityChange)
      if (!isPaused()) {
        void runTick()
      }
    },

    stop() {
      if (!started) return
      started = false
      clearTimer()
      abortController?.abort()
      abortController = undefined
      doc?.removeEventListener('visibilitychange', onVisibilityChange)
    },

    setActive(nextActive: boolean) {
      if (active === nextActive) return
      active = nextActive
      if (isPaused()) {
        clearTimer()
        abortController?.abort()
      } else {
        burstRemaining = burstTicksTotal
        void runTick()
      }
    },

    triggerBurst(immediate = true) {
      burstRemaining = burstTicksTotal
      if (isPaused()) return
      clearTimer()
      if (immediate && !inFlight) {
        void runTick()
      } else {
        scheduleNext(burstIntervalMs)
      }
    },

    isPaused,
    getCurrentIntervalMs,
  }
}

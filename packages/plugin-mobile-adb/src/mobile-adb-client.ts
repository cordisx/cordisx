import {
  type AdbCapabilityAccessLevel,
  type AdbDeviceDescriptor,
  type AdbDeviceSnapshot,
  type AdbKeyeventName,
  type AdbMeshNodeSummary,
  type AdbUiNode,
  canFullControlMobileAdb,
  canInspectMobileAdb,
  canInteractMobileAdb,
  MOBILE_ADB_CAPABILITY_ID,
  type MobileVisualActionEffect,
  normalizeAdbAccessLevel,
  type PaneActivityEventPayload,
} from './types.js'
import { parseAndroidUiXml } from './ui-xml-parser.js'

export interface MobileAdbInvokeOptions {
  readonly zoneId?: string | undefined
  readonly viaNodeId?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
}

export interface MobileAdbClient {
  listMeshAdbNodes(signal?: AbortSignal): Promise<readonly AdbMeshNodeSummary[]>
  listDevices(nodeId: string, options?: MobileAdbInvokeOptions): Promise<readonly AdbDeviceDescriptor[]>
  getDeviceInfo(
    nodeId: string,
    serial: string,
    options?: MobileAdbInvokeOptions,
  ): Promise<Partial<AdbDeviceDescriptor>>
  screenshot(
    nodeId: string,
    serial: string,
    options?: MobileAdbInvokeOptions,
  ): Promise<
    { readonly dataUrl?: string | undefined; readonly width?: number | undefined; readonly height?: number | undefined }
  >
  dumpUi(nodeId: string, serial: string, options?: MobileAdbInvokeOptions): Promise<readonly AdbUiNode[]>
  captureSnapshot(
    nodeId: string,
    serial: string,
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions & {
      readonly fallbackWidth?: number | undefined
      readonly fallbackHeight?: number | undefined
      readonly includeUiTree?: boolean | undefined
    },
  ): Promise<AdbDeviceSnapshot>
  tap(
    nodeId: string,
    input: { readonly serial: string; readonly x: number; readonly y: number },
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions,
  ): Promise<unknown>
  longPress(
    nodeId: string,
    input: {
      readonly serial: string
      readonly x: number
      readonly y: number
      readonly durationMs?: number | undefined
    },
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions,
  ): Promise<unknown>
  swipe(
    nodeId: string,
    input: {
      readonly serial: string
      readonly x1: number
      readonly y1: number
      readonly x2: number
      readonly y2: number
      readonly durationMs?: number | undefined
    },
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions,
  ): Promise<unknown>
  inputText(
    nodeId: string,
    input: { readonly serial: string; readonly text: string },
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions,
  ): Promise<unknown>
  keyevent(
    nodeId: string,
    input: { readonly serial: string; readonly key: AdbKeyeventName },
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions,
  ): Promise<unknown>
  connectWireless(
    nodeId: string,
    hostPort: string,
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions,
  ): Promise<unknown>
  disconnectWireless(
    nodeId: string,
    hostPort: string,
    accessLevel: AdbCapabilityAccessLevel,
    options?: MobileAdbInvokeOptions,
  ): Promise<unknown>
  reportActivityEvent?(event: PaneActivityEventPayload): void
  reportVisualEffect?(effect: MobileVisualActionEffect): void
}

export interface CreateMobileAdbClientOptions {
  readonly baseUrl?: string | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly now?: (() => number) | undefined
}

interface RawMeshNodeRecord {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health?: AdbMeshNodeSummary['health'] | undefined
  readonly zoneId?: string | undefined
  readonly viaNodeId?: string | undefined
  readonly cachedAdb?: {
    readonly available: boolean
    readonly accessLevel: AdbCapabilityAccessLevel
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

  let cachedAdb: RawMeshNodeRecord['cachedAdb']
  const caps = isRecord(raw.capabilities) ? raw.capabilities : undefined
  const deviceCaps = Array.isArray(caps?.deviceCapabilities) ? caps.deviceCapabilities : []
  for (const item of deviceCaps) {
    if (!isRecord(item) || item.id !== MOBILE_ADB_CAPABILITY_ID) continue
    const accessLevel = normalizeAdbAccessLevel(item.accessLevel)
    cachedAdb = {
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
    cachedAdb,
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

function parseDevicesPayload(data: unknown): AdbDeviceDescriptor[] {
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.devices)
    ? data.devices
    : []

  const devices: AdbDeviceDescriptor[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const serial = asString(item.serial)
    if (!serial) continue
    const stateRaw = asString(item.state)
    const state: AdbDeviceDescriptor['state'] = stateRaw === 'device'
        || stateRaw === 'offline'
        || stateRaw === 'unauthorized'
        || stateRaw === 'recovery'
        || stateRaw === 'bootloader'
      ? stateRaw
      : 'unknown'
    const isTcp = typeof item.isTcp === 'boolean' ? item.isTcp : item.carrier === 'adb'
    const carrier: 'usb' | 'adb' = item.carrier === 'adb' || isTcp ? 'adb' : 'usb'
    const model = asString(item.model)
    const displayName = asString(item.displayName) ?? (model ? `${model} (${serial})` : serial)
    devices.push({
      serial,
      state,
      carrier,
      isTcp,
      displayName,
      model,
      device: asString(item.device),
      product: asString(item.product),
      transportId: asString(item.transportId),
      androidVersion: asString(item.androidVersion),
      sdkInt: asNumber(item.sdkInt),
      resolution: asString(item.resolution),
      width: asNumber(item.width),
      height: asNumber(item.height),
      batteryLevel: asNumber(item.batteryLevel),
      batteryCharging: typeof item.batteryCharging === 'boolean' ? item.batteryCharging : undefined,
    })
  }
  return devices
}

function parseUiNodesPayload(data: unknown): readonly AdbUiNode[] {
  if (isRecord(data) && Array.isArray(data.nodes)) {
    const out: AdbUiNode[] = []
    for (const item of data.nodes) {
      if (!isRecord(item) || !isRecord(item.bounds)) continue
      const bx = asNumber(item.bounds.x)
      const by = asNumber(item.bounds.y)
      const bw = asNumber(item.bounds.width)
      const bh = asNumber(item.bounds.height)
      if (bx === undefined || by === undefined || bw === undefined || bh === undefined || bw <= 0 || bh <= 0) {
        continue
      }
      out.push({
        index: asNumber(item.index) ?? out.length,
        className: typeof item.className === 'string' ? item.className : '',
        resourceId: typeof item.resourceId === 'string' ? item.resourceId : '',
        text: typeof item.text === 'string' ? item.text : '',
        contentDesc: typeof item.contentDesc === 'string' ? item.contentDesc : '',
        packageName: typeof item.packageName === 'string' ? item.packageName : '',
        clickable: item.clickable === true,
        enabled: item.enabled !== false,
        focused: item.focused === true,
        selected: item.selected === true,
        scrollable: item.scrollable === true,
        checkable: item.checkable === true,
        checked: item.checked === true,
        bounds: { x: bx, y: by, width: bw, height: bh },
        depth: asNumber(item.depth) ?? 0,
      })
    }
    return out
  }
  if (isRecord(data) && typeof data.xml === 'string') {
    return parseAndroidUiXml(data.xml)
  }
  if (typeof data === 'string' && data.includes('<hierarchy')) {
    return parseAndroidUiXml(data)
  }
  return []
}

/** Fail-closed client-side guard before invoking `interact` Android ADB actions. */
export function assertMobileInteractAuthorized(accessLevel: AdbCapabilityAccessLevel, action: string): void {
  if (!canInteractMobileAdb(accessLevel)) {
    throw new Error(
      `Mobile ADB action "${action}" requires "interact" access level (current policy: "${accessLevel}")`,
    )
  }
}

/** Fail-closed client-side guard before invoking `full-control` Android ADB actions. */
export function assertMobileFullControlAuthorized(accessLevel: AdbCapabilityAccessLevel, action: string): void {
  if (!canFullControlMobileAdb(accessLevel)) {
    throw new Error(
      `Mobile ADB action "${action}" requires "full-control" access level (current policy: "${accessLevel}")`,
    )
  }
}

/**
 * Create a Mesh-backed client for `@cordisx/plugin-mobile-adb`.
 * Communicates exclusively through authenticated `/api/mesh/nodes/*` endpoints.
 */
export function createMobileAdbClient(options: CreateMobileAdbClientOptions = {}): MobileAdbClient {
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
    invokeOptions?: MobileAdbInvokeOptions,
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
      `/api/mesh/nodes/${encodeURIComponent(nodeId)}/capabilities/${MOBILE_ADB_CAPABILITY_ID}/invoke`,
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
      throw new Error(inner?.errorMessage ?? inner?.errorCode ?? `Mobile ADB "${action}" failed`)
    }
    return inner.data
  }

  return {
    async listMeshAdbNodes(signal) {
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
        rawNodes = [{ nodeId: 'self', displayName: '本机节点', isSelf: true }]
      }

      const summaries = await Promise.all(
        rawNodes.map(async (node): Promise<AdbMeshNodeSummary | undefined> => {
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
              const adbEntry = capRes.data.capabilities.find(
                item => item.descriptor?.id === MOBILE_ADB_CAPABILITY_ID,
              )
              if (!adbEntry?.descriptor) {
                return undefined
              }
              const effectiveLevel = normalizeAdbAccessLevel(
                adbEntry.effectiveAccessLevel
                  ?? (adbEntry.policy?.enabled === false ? 'disabled' : adbEntry.policy?.accessLevel),
              )
              return {
                nodeId: capRes.data.nodeId ?? node.nodeId,
                displayName: capRes.data.displayName ?? node.displayName,
                isSelf: typeof capRes.data.isSelf === 'boolean' ? capRes.data.isSelf : node.isSelf,
                health: node.health,
                zoneId: capRes.data.zoneId ?? node.zoneId,
                viaNodeId: node.viaNodeId,
                available: Boolean(adbEntry.descriptor.available),
                accessLevel: effectiveLevel,
                version: adbEntry.descriptor.version,
                unavailableReason: adbEntry.descriptor.unavailableReason,
                offline: capRes.data.offline,
                cached: capRes.data.cached,
              }
            }
          } catch {
            // Fall through to cached gossip summary.
          }

          if (node.cachedAdb) {
            return {
              nodeId: node.nodeId,
              displayName: node.displayName,
              isSelf: node.isSelf,
              health: node.health,
              zoneId: node.zoneId,
              viaNodeId: node.viaNodeId,
              available: node.cachedAdb.available,
              accessLevel: node.cachedAdb.accessLevel,
              version: node.cachedAdb.version,
              cached: true,
              offline: node.health === 'offline',
            }
          }
          return undefined
        }),
      )

      return summaries
        .filter((item): item is AdbMeshNodeSummary => item !== undefined)
        .sort((a, b) => {
          if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
          return a.displayName.localeCompare(b.displayName)
        })
    },

    async listDevices(nodeId, invokeOptions) {
      const data = await invokeCapability(nodeId, 'list-devices', {}, invokeOptions)
      return parseDevicesPayload(data)
    },

    async getDeviceInfo(nodeId, serial, invokeOptions) {
      const data = await invokeCapability(nodeId, 'device-info', { serial }, invokeOptions)
      if (!isRecord(data)) return {}
      return {
        model: asString(data.model),
        androidVersion: asString(data.androidVersion),
        sdkInt: asNumber(data.sdkInt),
        resolution: asString(data.resolution),
        width: asNumber(data.width),
        height: asNumber(data.height),
        batteryLevel: asNumber(data.batteryLevel),
        batteryCharging: typeof data.batteryCharging === 'boolean' ? data.batteryCharging : undefined,
      }
    },

    async screenshot(nodeId, serial, invokeOptions) {
      const data = await invokeCapability(nodeId, 'screenshot', { serial }, invokeOptions)
      if (!isRecord(data)) return {}
      const directUrl = asString(data.dataUrl)
      const base64 = asString(data.base64)
      const dataUrl = directUrl ?? (base64 ? `data:image/png;base64,${base64}` : undefined)
      return {
        dataUrl,
        width: asNumber(data.width),
        height: asNumber(data.height),
      }
    },

    async dumpUi(nodeId, serial, invokeOptions) {
      const data = await invokeCapability(nodeId, 'dump-ui', { serial }, invokeOptions)
      return parseUiNodesPayload(data)
    },

    async captureSnapshot(nodeId, serial, accessLevel, captureOptions = {}) {
      const shouldDumpUi = captureOptions.includeUiTree !== false && canInspectMobileAdb(accessLevel)
      const [shot, nodes] = await Promise.all([
        this.screenshot(nodeId, serial, captureOptions),
        shouldDumpUi
          ? this.dumpUi(nodeId, serial, captureOptions).catch(() => [] as readonly AdbUiNode[])
          : Promise.resolve([] as readonly AdbUiNode[]),
      ])

      const maxNodeX = nodes.reduce((acc, n) => Math.max(acc, n.bounds.x + n.bounds.width), 0)
      const maxNodeY = nodes.reduce((acc, n) => Math.max(acc, n.bounds.y + n.bounds.height), 0)
      const screenWidth = shot.width ?? captureOptions.fallbackWidth ?? (maxNodeX > 0 ? maxNodeX : 1080)
      const screenHeight = shot.height ?? captureOptions.fallbackHeight ?? (maxNodeY > 0 ? maxNodeY : 2400)

      return {
        serial,
        screenshotDataUrl: shot.dataUrl,
        screenWidth,
        screenHeight,
        nodes,
        capturedAtMs: now(),
      }
    },

    async tap(nodeId, input, accessLevel, invokeOptions) {
      assertMobileInteractAuthorized(accessLevel, 'tap')
      return await invokeCapability(
        nodeId,
        'tap',
        { serial: input.serial, x: Math.round(input.x), y: Math.round(input.y) },
        invokeOptions,
      )
    },

    async longPress(nodeId, input, accessLevel, invokeOptions) {
      assertMobileInteractAuthorized(accessLevel, 'long-press')
      return await invokeCapability(
        nodeId,
        'long-press',
        {
          serial: input.serial,
          x: Math.round(input.x),
          y: Math.round(input.y),
          ...(input.durationMs !== undefined ? { durationMs: Math.round(input.durationMs) } : {}),
        },
        invokeOptions,
      )
    },

    async swipe(nodeId, input, accessLevel, invokeOptions) {
      assertMobileInteractAuthorized(accessLevel, 'swipe')
      return await invokeCapability(
        nodeId,
        'swipe',
        {
          serial: input.serial,
          x1: Math.round(input.x1),
          y1: Math.round(input.y1),
          x2: Math.round(input.x2),
          y2: Math.round(input.y2),
          ...(input.durationMs !== undefined ? { durationMs: Math.round(input.durationMs) } : {}),
        },
        invokeOptions,
      )
    },

    async inputText(nodeId, input, accessLevel, invokeOptions) {
      assertMobileInteractAuthorized(accessLevel, 'input-text')
      return await invokeCapability(
        nodeId,
        'input-text',
        { serial: input.serial, text: input.text },
        invokeOptions,
      )
    },

    async keyevent(nodeId, input, accessLevel, invokeOptions) {
      assertMobileInteractAuthorized(accessLevel, 'keyevent')
      return await invokeCapability(
        nodeId,
        'keyevent',
        { serial: input.serial, key: input.key },
        invokeOptions,
      )
    },

    async connectWireless(nodeId, hostPort, accessLevel, invokeOptions) {
      assertMobileFullControlAuthorized(accessLevel, 'connect-wireless')
      return await invokeCapability(nodeId, 'connect-wireless', { hostPort }, invokeOptions)
    },

    async disconnectWireless(nodeId, hostPort, accessLevel, invokeOptions) {
      assertMobileFullControlAuthorized(accessLevel, 'disconnect-wireless')
      return await invokeCapability(nodeId, 'disconnect-wireless', { hostPort }, invokeOptions)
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

    reportVisualEffect(effect) {
      void fetchFn(`${base}/api/pane-effects/emit`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(effect),
      }).catch(() => {
        // Best-effort fire-and-forget visual effect sync; silently ignore if endpoint is absent.
      })
    },
  }
}

export interface AdaptiveFramePollerOptions {
  /** Fast burst cadence right after tap/swipe/nav/device switch (default: 600ms). */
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
 * Adaptive frame polling controller for Android ADB screen frames:
 * - Fast burst (~600ms) right after tap/swipe/nav or device switch.
 * - Relaxes automatically to calm idle polling (~2500ms).
 * - Automatically pauses when `document.visibilityState === 'hidden'` or pane is inactive.
 */
export function createAdaptiveFramePoller(options: AdaptiveFramePollerOptions): AdaptiveFramePoller {
  const burstIntervalMs = Math.max(200, options.burstIntervalMs ?? 600)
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
      // Keep poller resilient across transient ADB timeouts.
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

import type {
  BrowserInspectResult,
  BrowserLightInteractAction,
  BrowserMeshNodeSummary,
  BrowserProfile,
  BrowserScreenshotResult,
  BrowserViewportMode,
  CdpTargetInfo,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
  PublicOpenBrowserWindow,
  StreamQualityMode,
  ViewportBox,
} from '../types.js'

export interface BrowserProfilesResponse {
  readonly profiles: readonly PublicBrowserProfile[]
  readonly lockedIds: readonly string[]
  readonly canManagePlatform: boolean
  readonly canLaunchPrivileged: boolean
  readonly canManageProfiles: boolean
  readonly canComment: boolean
  readonly canInteract: boolean
  readonly meshAttached: boolean
  readonly localNodeId?: string | undefined
}

export interface BrowserCdpApiClient {
  listProfiles(): Promise<BrowserProfilesResponse>
  listMeshNodes?(signal?: AbortSignal): Promise<readonly BrowserMeshNodeSummary[]>
  saveProfile(input: {
    readonly id: string
    readonly layer: 'user' | 'platform'
    readonly profile: Partial<BrowserProfile>
    readonly locked?: boolean | undefined
  }): Promise<{ readonly profile: PublicBrowserProfile }>
  deleteProfile(id: string, layer: 'user' | 'platform'): Promise<void>
  setProfileLock(id: string, locked: boolean): Promise<void>
  discoverLocal(): Promise<readonly PublicDiscoveredChromeEndpoint[]>
  listOpenWindows?(): Promise<readonly PublicOpenBrowserWindow[]>
  listSessions(): Promise<readonly PublicBrowserSessionSummary[]>
  startSession(input: {
    readonly profileId?: string | undefined
    readonly discoveredEndpointId?: string | undefined
    readonly initialUrl?: string | undefined
    readonly passive?: boolean | undefined
    readonly forceRetry?: boolean | undefined
  }): Promise<PublicBrowserSessionSummary>
  stopSession(sessionId: string): Promise<void>
  listTargets(sessionId: string): Promise<readonly CdpTargetInfo[]>
  createTarget(sessionId: string, url?: string): Promise<readonly CdpTargetInfo[]>
  activateTarget(sessionId: string, targetId: string): Promise<readonly CdpTargetInfo[]>
  closeTarget(sessionId: string, targetId: string): Promise<readonly CdpTargetInfo[]>
  navigate(
    sessionId: string,
    input: {
      readonly action: 'goto' | 'back' | 'forward' | 'reload'
      readonly url?: string | undefined
      readonly targetId?: string | undefined
      readonly ignoreCache?: boolean | undefined
    },
  ): Promise<{ readonly activeUrl?: string | undefined }>
  setViewport(
    sessionId: string,
    viewport: {
      readonly mode?: BrowserViewportMode | undefined
      readonly width?: number | undefined
      readonly height?: number | undefined
      readonly deviceScaleFactor?: number | undefined
      readonly pageScaleFactor?: number | undefined
      readonly targetId?: string | undefined
    },
  ): Promise<void>
  getFavicon?(
    sessionId: string,
    targetId?: string,
  ): Promise<{ readonly faviconDataUrl?: string | undefined; readonly sourceUrl?: string | undefined }>
  getThumbnail?(
    sessionId: string,
    targetId?: string,
  ): Promise<{ readonly thumbnailDataUrl?: string | undefined }>
  inspectPoint(sessionId: string, x: number, y: number, targetId?: string): Promise<BrowserInspectResult>
  captureScreenshot(
    sessionId: string,
    options?: { readonly box?: ViewportBox | undefined; readonly targetId?: string | undefined },
  ): Promise<BrowserScreenshotResult>
  interact(sessionId: string, action: BrowserLightInteractAction, targetId?: string): Promise<void>
  buildStreamWsUrl(
    sessionId: string,
    options?: {
      readonly targetId?: string | undefined
      readonly mode?: BrowserViewportMode | undefined
      readonly width?: number | undefined
      readonly height?: number | undefined
      readonly dpr?: number | undefined
      readonly binary?: boolean | undefined
      readonly transport?: 'auto' | 'binary' | 'h264' | 'webrtc' | undefined
      readonly quality?: StreamQualityMode | undefined
      readonly remote?: boolean | undefined
      readonly webcodecs?: boolean | undefined
    },
  ): string
}

async function requestJson<T>(
  fetchFn: typeof fetch,
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetchFn(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const payload = (await response.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!response.ok) {
    const err = new Error(payload.message || payload.error || `Request failed (${response.status})`) as Error & {
      code?: string
      status?: number
    }
    if (typeof payload.error === 'string' && payload.error.trim()) {
      err.code = payload.error.trim()
    }
    err.status = response.status
    throw err
  }
  return payload as T
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function parseMeshNodeRecord(raw: unknown, defaultSelf: boolean): BrowserMeshNodeSummary | undefined {
  if (!isRecord(raw)) return undefined
  const nodeId = asNonEmptyString(raw.nodeId ?? raw.id)
  if (!nodeId) return undefined
  const displayName = asNonEmptyString(raw.displayName ?? raw.name) ?? nodeId
  const healthRaw = asNonEmptyString(raw.health)
  const health = healthRaw === 'healthy'
      || healthRaw === 'degraded'
      || healthRaw === 'draining'
      || healthRaw === 'reconciling'
      || healthRaw === 'offline'
    ? healthRaw
    : undefined
  return {
    nodeId,
    displayName,
    isSelf: typeof raw.isSelf === 'boolean' ? raw.isSelf : defaultSelf,
    ...(health ? { health } : {}),
  }
}

function extractMeshNodesFromPayload(payload: unknown): readonly BrowserMeshNodeSummary[] {
  if (!isRecord(payload)) return []
  const byId = new Map<string, BrowserMeshNodeSummary>()
  const selfNode = parseMeshNodeRecord(payload.self, true)
  if (selfNode) byId.set(selfNode.nodeId, selfNode)
  const peers = Array.isArray(payload.peers) ? payload.peers : []
  for (const peer of peers) {
    const parsed = parseMeshNodeRecord(peer, false)
    if (parsed && !byId.has(parsed.nodeId)) byId.set(parsed.nodeId, parsed)
  }
  const nodes = Array.isArray(payload.nodes) ? payload.nodes : []
  for (const node of nodes) {
    const isSelf = isRecord(node) && typeof node.isSelf === 'boolean'
      ? node.isSelf
      : Boolean(selfNode && isRecord(node) && node.nodeId === selfNode.nodeId)
    const parsed = parseMeshNodeRecord(node, isSelf)
    if (parsed && !byId.has(parsed.nodeId)) byId.set(parsed.nodeId, parsed)
  }
  return [...byId.values()]
}

export function createBrowserCdpApiClient(options: {
  readonly baseUrl?: string | undefined
  readonly fetchFn?: typeof fetch | undefined
} = {}): BrowserCdpApiClient {
  const base = (options.baseUrl ?? '/api/browser-cdp').replace(/\/+$/u, '')
  const apiOriginPrefix = base.endsWith('/api/browser-cdp') ? base.slice(0, -'/api/browser-cdp'.length) : ''
  const fetchFn = options.fetchFn ?? fetch

  return {
    async listProfiles() {
      return await requestJson<BrowserProfilesResponse>(fetchFn, `${base}/profiles`)
    },
    async listMeshNodes(signal) {
      const readEndpoint = async (path: string): Promise<{ ok: boolean; status: number; data: unknown }> => {
        const res = await fetchFn(`${apiOriginPrefix}${path}`, {
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
        })
        const data = await res.json().catch(() => ({}))
        return { ok: res.ok, status: res.status, data }
      }
      try {
        const nodesRes = await readEndpoint('/api/mesh/nodes')
        if (nodesRes.ok) {
          const parsed = extractMeshNodesFromPayload(nodesRes.data)
          if (parsed.length > 0) return parsed
        }
        if (nodesRes.status === 404 || nodesRes.status === 405) {
          const statusRes = await readEndpoint('/api/mesh/status')
          if (statusRes.ok) {
            const parsed = extractMeshNodesFromPayload(statusRes.data)
            if (parsed.length > 0) return parsed
          }
        }
      } catch {
        // Mesh API unavailable -> fall back to local computer entry cleanly.
      }
      return [{ nodeId: 'self', displayName: '本机', isSelf: true }]
    },
    async saveProfile(input) {
      return await requestJson<{ profile: PublicBrowserProfile }>(
        fetchFn,
        `${base}/profiles/${encodeURIComponent(input.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            layer: input.layer,
            profile: input.profile,
            ...(input.locked === undefined ? {} : { locked: input.locked }),
          }),
        },
      )
    },
    async deleteProfile(id, layer) {
      await requestJson(fetchFn, `${base}/profiles/${encodeURIComponent(id)}?layer=${encodeURIComponent(layer)}`, {
        method: 'DELETE',
      })
    },
    async setProfileLock(id, locked) {
      await requestJson(fetchFn, `${base}/profiles/${encodeURIComponent(id)}/lock`, {
        method: 'POST',
        body: JSON.stringify({ locked }),
      })
    },
    async discoverLocal() {
      const data = await requestJson<{ endpoints: readonly PublicDiscoveredChromeEndpoint[] }>(
        fetchFn,
        `${base}/discover`,
        { method: 'POST', body: '{}' },
      )
      return data.endpoints
    },
    async listOpenWindows() {
      const data = await requestJson<{ windows: readonly PublicOpenBrowserWindow[] }>(
        fetchFn,
        `${base}/open-windows`,
      )
      return Array.isArray(data.windows) ? data.windows : []
    },
    async listSessions() {
      const data = await requestJson<{ sessions: readonly PublicBrowserSessionSummary[] }>(fetchFn, `${base}/sessions`)
      return data.sessions
    },
    async startSession(input) {
      const data = await requestJson<{ session: PublicBrowserSessionSummary }>(fetchFn, `${base}/sessions`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
      return data.session
    },
    async stopSession(sessionId) {
      await requestJson(fetchFn, `${base}/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
    },
    async listTargets(sessionId) {
      const data = await requestJson<{ targets: readonly CdpTargetInfo[] }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/targets`,
      )
      return data.targets
    },
    async createTarget(sessionId, url = 'about:blank') {
      const data = await requestJson<{ targets: readonly CdpTargetInfo[] }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/targets`,
        { method: 'POST', body: JSON.stringify({ url }) },
      )
      return data.targets
    },
    async activateTarget(sessionId, targetId) {
      const data = await requestJson<{ targets: readonly CdpTargetInfo[] }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/targets/${encodeURIComponent(targetId)}/activate`,
        { method: 'POST', body: '{}' },
      )
      return data.targets
    },
    async closeTarget(sessionId, targetId) {
      const data = await requestJson<{ targets: readonly CdpTargetInfo[] }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/targets/${encodeURIComponent(targetId)}`,
        { method: 'DELETE' },
      )
      return data.targets
    },
    async navigate(sessionId, input) {
      return await requestJson<{ activeUrl?: string }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/navigate`,
        { method: 'POST', body: JSON.stringify(input) },
      )
    },
    async setViewport(sessionId, viewport) {
      await requestJson(fetchFn, `${base}/sessions/${encodeURIComponent(sessionId)}/viewport`, {
        method: 'POST',
        body: JSON.stringify(viewport),
      })
    },
    async getFavicon(sessionId, targetId) {
      const qs = targetId ? `?targetId=${encodeURIComponent(targetId)}` : ''
      return await requestJson<{ faviconDataUrl?: string; sourceUrl?: string }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/favicon${qs}`,
      )
    },
    async getThumbnail(sessionId, targetId) {
      const qs = targetId ? `?targetId=${encodeURIComponent(targetId)}` : ''
      return await requestJson<{ thumbnailDataUrl?: string }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/thumbnail${qs}`,
      )
    },
    async inspectPoint(sessionId, x, y, targetId) {
      const data = await requestJson<{ inspected: BrowserInspectResult }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/inspect`,
        { method: 'POST', body: JSON.stringify({ x, y, ...(targetId ? { targetId } : {}) }) },
      )
      return data.inspected
    },
    async captureScreenshot(sessionId, opts = {}) {
      const data = await requestJson<{ screenshot: BrowserScreenshotResult }>(
        fetchFn,
        `${base}/sessions/${encodeURIComponent(sessionId)}/screenshot`,
        { method: 'POST', body: JSON.stringify(opts) },
      )
      return data.screenshot
    },
    async interact(sessionId, action, targetId) {
      await requestJson(fetchFn, `${base}/sessions/${encodeURIComponent(sessionId)}/interact`, {
        method: 'POST',
        body: JSON.stringify({ action, ...(targetId ? { targetId } : {}) }),
      })
    },
    buildStreamWsUrl(sessionId, opts = {}) {
      const protocol = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const host = typeof window !== 'undefined' ? window.location.host : '127.0.0.1'
      const params = new URLSearchParams({ sessionId })
      if (opts.targetId) params.set('targetId', opts.targetId)
      if (opts.mode) params.set('mode', opts.mode)
      if (opts.width) params.set('width', String(Math.round(opts.width)))
      if (opts.height) params.set('height', String(Math.round(opts.height)))
      if (opts.dpr) params.set('dpr', String(Math.round(opts.dpr * 100) / 100))
      if (opts.binary) params.set('binary', '1')
      if (opts.transport) params.set('transport', opts.transport)
      if (opts.quality) params.set('quality', opts.quality)
      if (opts.remote) params.set('remote', '1')
      if (opts.webcodecs !== undefined) params.set('webcodecs', opts.webcodecs ? '1' : '0')
      return `${protocol}//${host}${base}/stream?${params.toString()}`
    },
  }
}

import type { CdpTargetInfo, DiscoveredChromeEndpoint, PublicOpenBrowserWindow } from './types.js'

export interface OpenWindowsSessionLike {
  readonly sessionId: string
  readonly profileId?: string | undefined
  readonly profileName: string
  readonly status: 'connecting' | 'connected' | 'closed' | 'error'
  readonly activeTargetId?: string | undefined
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly targetNodeId?: string | undefined
  readonly browserVersion?: string | undefined
  readonly listTargets: (activeTargetId?: string) => Promise<readonly CdpTargetInfo[]>
}

export async function enumerateOpenBrowserWindows(input: {
  readonly sessions: Iterable<OpenWindowsSessionLike>
  readonly localNodeId: string
  readonly allowLocalDiscovery: boolean
  readonly connectedWsUrls?: ReadonlySet<string> | undefined
  readonly passive?: boolean | undefined
  readonly discoverFn: () => Promise<readonly DiscoveredChromeEndpoint[]>
  readonly cacheDiscovered: (ep: DiscoveredChromeEndpoint) => void
  readonly fetchFn: (url: string, init?: RequestInit) => Promise<Response>
  readonly getCachedFavicon?: (query: {
    readonly sessionId?: string | undefined
    readonly targetId?: string | undefined
    readonly url?: string | undefined
  }) => string | undefined
  readonly getCachedThumbnail?: (query: {
    readonly sessionId: string
    readonly targetId: string
  }) => string | undefined
}): Promise<readonly PublicOpenBrowserWindow[]> {
  const {
    sessions,
    localNodeId,
    allowLocalDiscovery,
    connectedWsUrls,
    passive = true,
    discoverFn,
    cacheDiscovered,
    fetchFn,
    getCachedFavicon,
    getCachedThumbnail,
  } = input
  const results: PublicOpenBrowserWindow[] = []
  const seenKeys = new Set<string>()

  // 1. Enumerate open pages from active CDP sessions
  for (const session of sessions) {
    if (session.status !== 'connected') continue
    const targets = await session.listTargets(session.activeTargetId).catch(() => [])
    const nodeId = session.targetNodeId ?? localNodeId
    const isLocal = nodeId === localNodeId || nodeId === 'self'
    const browserName = session.browserVersion?.split('/')[0]?.trim() || 'Chrome'
    for (const target of targets) {
      if (target.type !== 'page') continue
      const key = `session:${session.sessionId}:${target.targetId}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      const url = target.url || 'about:blank'
      const faviconDataUrl = getCachedFavicon?.({
        sessionId: session.sessionId,
        targetId: target.targetId,
        url,
      })
      const thumbnailDataUrl = getCachedThumbnail?.({
        sessionId: session.sessionId,
        targetId: target.targetId,
      })
      results.push({
        id: key,
        nodeId,
        nodeLabel: isLocal ? '本机' : nodeId,
        isLocalNode: isLocal,
        browserName,
        accountLabel: session.accountLabel ?? session.profileName,
        ...(session.accountAvatarUrl ? { accountAvatarUrl: session.accountAvatarUrl } : {}),
        sessionId: session.sessionId,
        profileId: session.profileId,
        targetId: target.targetId,
        ...(typeof target.browserWindowId === 'number' ? { browserWindowId: target.browserWindowId } : {}),
        title: target.title || target.url || 'New Tab',
        url,
        ...(faviconDataUrl ? { faviconDataUrl } : {}),
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      })
    }
  }

  // 2. Expose locally discovered Chrome instances without dialing DevToolsActivePort during passive polls
  if (allowLocalDiscovery) {
    const found = await discoverFn().catch(() => [])
    for (const ep of found) {
      cacheDiscovered(ep)
      // Already connected via a persistent shared browser-level CDP session -> tabs already listed in step 1.
      if (connectedWsUrls?.has(ep.wsUrl)) continue

      let listedPages: Array<{ id?: string; type?: string; title?: string; url?: string }> = []
      const shouldProbeHttpList = !(passive && ep.source === 'devtools-active-port')
      if (shouldProbeHttpList) {
        try {
          const res = await fetchFn(`http://${ep.host}:${ep.port}/json/list`, {
            signal: AbortSignal.timeout(800),
          })
          if (res.ok) {
            const parsed = (await res.json().catch(() => [])) as unknown
            if (Array.isArray(parsed)) {
              listedPages = parsed.filter(
                (item): item is { id?: string; type?: string; title?: string; url?: string } =>
                  Boolean(item && typeof item === 'object' && (item as { type?: string }).type === 'page'),
              )
            }
          }
        } catch {
          // Non-fatal: still expose the discovered browser endpoint cleanly below.
        }
      }

      if (listedPages.length > 0) {
        for (const page of listedPages) {
          const targetId = typeof page.id === 'string' ? page.id : undefined
          const url = typeof page.url === 'string' && page.url ? page.url : 'about:blank'
          const title = typeof page.title === 'string' && page.title ? page.title : url
          const key = `discovered:${ep.id}:${targetId ?? url}`
          if (seenKeys.has(key)) continue
          seenKeys.add(key)
          const faviconDataUrl = getCachedFavicon?.({ targetId, url })
          results.push({
            id: key,
            nodeId: localNodeId,
            nodeLabel: '本机',
            isLocalNode: true,
            browserName: ep.browserName || 'Chrome',
            accountLabel: ep.accountLabel ?? '日常浏览器',
            ...(ep.accountAvatarUrl ? { accountAvatarUrl: ep.accountAvatarUrl } : {}),
            discoveredEndpointId: ep.id,
            targetId,
            title,
            url,
            ...(faviconDataUrl ? { faviconDataUrl } : {}),
          })
        }
      } else {
        const key = `discovered:${ep.id}`
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          results.push({
            id: key,
            nodeId: localNodeId,
            nodeLabel: '本机',
            isLocalNode: true,
            browserName: ep.browserName || 'Chrome',
            accountLabel: ep.accountLabel ?? '日常浏览器',
            ...(ep.accountAvatarUrl ? { accountAvatarUrl: ep.accountAvatarUrl } : {}),
            discoveredEndpointId: ep.id,
            title: ep.browserName || 'Google Chrome',
            url: 'about:blank',
          })
        }
      }
    }
  }

  return results
}

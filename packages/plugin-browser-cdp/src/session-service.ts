import { randomUUID } from 'node:crypto'
import type {
  BrowserCdpActivityHookPayload,
  BrowserCdpObservabilityHooks,
  BrowserFocusedInputRect,
  BrowserInspectResult,
  BrowserLightInteractAction,
  BrowserMeshAccessLevel,
  BrowserProfile,
  BrowserProfileMode,
  BrowserScreenshotResult,
  BrowserViewportMode,
  BrowserVisualEffectEmitter,
  CdpTargetInfo,
  DiscoveredChromeEndpoint,
  MeshRegistryAdapter,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
  PublicOpenBrowserWindow,
  ScreencastFramePayload,
  ViewportBox,
} from './types.js'
import { CdpClient, type CdpClientOptions, type ScreencastHandle, type ScreencastOptions } from './cdp-client.js'
import { CdpConnectionPool, type DevToolsDeclineRecord } from './cdp-connection-pool.js'
import type { SafeBrowserCursor } from './cursor-utils.js'
import { type DiscoverChromeOptions, discoverRunningChromeEndpoints, toPublicDiscoveredEndpoint } from './discovery.js'
import { EMPTY_FOCUSED_INPUT_RECT } from './focus-rect-probe.js'
import {
  captureCachedTargetThumbnail,
  extractPageFavicon,
  type FaviconCache,
  type FaviconFetchResult,
  getCachedTargetFavicon,
  getCachedTargetThumbnail,
  type ThumbnailCache,
} from './favicon-fetcher.js'
import { BrowserCdpMeshBridge } from './mesh-bridge.js'
import { enumerateOpenBrowserWindows } from './open-windows.js'
import { ManagedBrowserProcessManager } from './process-manager.js'
import { BrowserProfileStore } from './profile-store.js'
import { authorizeBrowserCapability, type BrowserPolicyLike } from './rbac.js'
import { captureAnnotatedRegion, inspectPoint, performLightInteraction } from './review-inspector.js'
import { dispatchBrowserCdpMeshAction } from './session-mesh-actions.js'
import { emitBrowserInteractionVisualEffect } from './session-visual-effects.js'
import {
  type ActiveBrowserSession,
  applyOrderedSessionTargets,
  defaultEmitVisualEffect,
  makeSessionError as makeError,
  toPublicSession,
} from './session-service-helpers.js'
import { parseNavigableUrl, urlsEffectivelyMatch } from './url-utils.js'
import {
  isWebRtcCapturableUrl,
  resolveBundledWebRtcExtensionDir,
  WebRtcCompanionBridge,
  type WebRtcCompanionInboundSignal,
  type WebRtcCompanionOutboundSignal,
} from './webrtc-companion.js'

export interface BrowserCdpActionContext {
  readonly conversationId?: string | undefined
  readonly paneId?: string | undefined
  readonly accountId?: string | undefined
  readonly actor?: 'ai' | 'user' | undefined
  readonly skipActivityLog?: boolean | undefined
}

export interface BrowserCdpSessionServiceOptions {
  readonly profileStore?: BrowserProfileStore | undefined
  readonly processManager?: ManagedBrowserProcessManager | undefined
  readonly meshAdapter?: MeshRegistryAdapter | undefined
  readonly observabilityHooks?: BrowserCdpObservabilityHooks | undefined
  readonly cdpClientFactory?: ((wsUrl: string, options?: CdpClientOptions) => CdpClient) | undefined
  readonly discoverFn?: ((options?: DiscoverChromeOptions) => Promise<readonly DiscoveredChromeEndpoint[]>) | undefined
  readonly fetchFn?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined
  readonly onVisualEffect?: BrowserVisualEffectEmitter | undefined
  readonly devToolsDeclineCooldownMs?: number | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Central server-side orchestrator for `@cordisx/plugin-browser-cdp`.
 * Connects/launches Chrome via CDP, proxies target/screencast/inspect/interact actions,
 * projects active browsers into the host Mesh registry as abstract devices, and enforces RBAC.
 */
export class BrowserCdpSessionService {
  readonly profileStore: BrowserProfileStore
  readonly processManager: ManagedBrowserProcessManager
  readonly meshBridge: BrowserCdpMeshBridge
  private readonly cdpClientFactory: (wsUrl: string, options?: CdpClientOptions) => CdpClient
  private readonly discoverFn: (options?: DiscoverChromeOptions) => Promise<readonly DiscoveredChromeEndpoint[]>
  private readonly fetchFn: (input: string, init?: RequestInit) => Promise<Response>
  private readonly observabilityHooks?: BrowserCdpObservabilityHooks | undefined
  private readonly emitVisualEffect: BrowserVisualEffectEmitter
  private readonly sessions = new Map<string, ActiveBrowserSession>()
  private readonly connectionPool: CdpConnectionPool<
    ActiveBrowserSession & {
      readonly isConnected: () => boolean
      readonly toSummary: () => PublicBrowserSessionSummary
    }
  >
  private readonly discoveredCache = new Map<string, DiscoveredChromeEndpoint>()
  private readonly faviconCache: FaviconCache = new Map()
  private readonly thumbnailCache: ThumbnailCache = new Map()
  private readonly now: () => number

  constructor(options: BrowserCdpSessionServiceOptions = {}) {
    this.profileStore = options.profileStore ?? new BrowserProfileStore()
    this.processManager = options.processManager ?? new ManagedBrowserProcessManager()
    this.meshBridge = new BrowserCdpMeshBridge(options.meshAdapter)
    this.observabilityHooks = options.observabilityHooks
    this.cdpClientFactory = options.cdpClientFactory ?? ((url, opts) => new CdpClient(url, opts))
    this.discoverFn = options.discoverFn ?? discoverRunningChromeEndpoints
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
    this.emitVisualEffect = options.onVisualEffect ?? defaultEmitVisualEffect
    this.now = options.now ?? Date.now
    this.connectionPool = new CdpConnectionPool({
      cooldownMs: options.devToolsDeclineCooldownMs,
      now: this.now,
    })

    this.meshBridge.registerCapabilityHandler(async (action, params) => {
      return await this.executeMeshCapabilityAction(action, params)
    })
  }

  getDevToolsDeclineState(wsUrl: string): DevToolsDeclineRecord | undefined {
    return this.connectionPool.getDeclineState(wsUrl)
  }

  private emitActivity(
    session: ActiveBrowserSession,
    event: Omit<BrowserCdpActivityHookPayload, 'sessionId' | 'paneId' | 'paneType' | 'targetNodeId' | 'accountId'>,
    ctx?: BrowserCdpActionContext,
  ): void {
    const hook = this.observabilityHooks?.onActivity
    if (!hook) return
    const paneId = ctx?.paneId?.trim() || session.paneId || `browser-cdp:${session.sessionId}`
    const conversationId = ctx?.conversationId?.trim() || session.conversationId
    const accountId = ctx?.accountId?.trim() || session.ownerAccountId
    void Promise.resolve(hook({
      sessionId: session.sessionId,
      accountId,
      ...(conversationId ? { conversationId } : {}),
      paneId,
      paneType: 'browser-cdp',
      ...(session.targetNodeId ? { targetNodeId: session.targetNodeId } : {}),
      ...event,
    })).catch(() => undefined)
  }

  private async resolveDebuggerWsUrl(cdpUrl: string): Promise<string> {
    const parsed = new URL(cdpUrl)
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      return cdpUrl
    }
    const base = cdpUrl.replace(/\/+$/u, '')
    const response = await this.fetchFn(`${base}/json/version`)
    if (!response.ok) {
      throw makeError('CDP_ENDPOINT_UNREACHABLE', `CDP endpoint returned HTTP ${response.status}`, 502)
    }
    const data = (await response.json()) as { webSocketDebuggerUrl?: string }
    if (!data.webSocketDebuggerUrl) {
      throw makeError('CDP_WS_URL_MISSING', 'CDP /json/version did not return webSocketDebuggerUrl', 502)
    }
    return data.webSocketDebuggerUrl
  }

  /** Run Mode 1a auto-discovery and cache internal WS endpoints server-side. */
  async discoverLocalBrowsers(
    options: DiscoverChromeOptions = {},
  ): Promise<readonly PublicDiscoveredChromeEndpoint[]> {
    const found = await this.discoverFn(options)
    this.discoveredCache.clear()
    for (const endpoint of found) {
      this.discoveredCache.set(endpoint.id, endpoint)
    }
    return found.map(toPublicDiscoveredEndpoint)
  }

  listSessions(): readonly PublicBrowserSessionSummary[] {
    return [...this.sessions.values()].map(toPublicSession)
  }

  getSessionSummary(sessionId: string): PublicBrowserSessionSummary | undefined {
    const session = this.sessions.get(sessionId)
    return session ? toPublicSession(session) : undefined
  }

  private requireSession(sessionId: string): ActiveBrowserSession {
    const session = this.sessions.get(sessionId)
    if (!session || session.status === 'closed') {
      throw makeError('SESSION_NOT_FOUND', `Browser session "${sessionId}" is not active.`, 404)
    }
    return session
  }

  private syncMeshProjection(session: ActiveBrowserSession): void {
    this.meshBridge.registerBrowserEndpoint({
      sessionId: session.sessionId,
      profileId: session.profileId,
      displayName: session.profileName,
      mode: session.mode,
      zoneIds: session.meshZoneIds,
      accessLevel: session.meshAccessLevel,
      browserVersion: session.browserVersion,
      activeUrl: session.activeUrl,
      health: session.status === 'connected' ? 'healthy' : session.status === 'error' ? 'degraded' : 'offline',
    })
  }

  /** Connect to an existing Chrome (Mode 1a/1b) or launch a managed Chrome (Mode 2). */
  async startSession(input: {
    readonly accountId: string
    readonly policy: BrowserPolicyLike
    readonly profileId?: string | undefined
    readonly discoveredEndpointId?: string | undefined
    readonly initialUrl?: string | undefined
    readonly conversationId?: string | undefined
    readonly paneId?: string | undefined
    readonly passive?: boolean | undefined
    readonly forceRetry?: boolean | undefined
  }): Promise<PublicBrowserSessionSummary> {
    const viewDecision = authorizeBrowserCapability(input.policy, 'view')
    if (!viewDecision.allowed) {
      throw makeError('FORBIDDEN', `Requires ${viewDecision.requiredScope ?? 'browser.view'}`, 403)
    }

    let normalizedInitialUrl: string | undefined
    if (input.initialUrl !== undefined && input.initialUrl.trim() !== '') {
      const interactDecision = authorizeBrowserCapability(input.policy, 'interact')
      if (!interactDecision.allowed) {
        throw makeError('FORBIDDEN', `Requires ${interactDecision.requiredScope ?? 'browser.interact'}`, 403)
      }
      const parsedInitial = parseNavigableUrl(input.initialUrl)
      if (!parsedInitial.ok) {
        if (parsedInitial.reason === 'unsupported-scheme') {
          throw makeError('UNSUPPORTED_URL_SCHEME', 'Only http:, https:, and about: URLs are permitted.', 400)
        }
        throw makeError('INVALID_URL', 'Please provide a valid http(s) URL or hostname.', 400)
      }
      normalizedInitialUrl = parsedInitial.url
    }

    let profile: BrowserProfile | undefined
    let wsUrl: string
    let isDevToolsActivePort = false
    let mode: BrowserProfileMode = 'auto-discover'
    let profileName = 'Chrome CDP'
    let managedInstanceId: string | undefined
    let managedPid: number | undefined
    let webrtcExtensionDir: string | undefined
    let meshZoneIds: readonly string[] | undefined
    let meshAccessLevel: BrowserMeshAccessLevel = 'comment-inspect'
    let targetNodeId: string | undefined
    let accountLabel: string | undefined
    let accountAvatarUrl: string | undefined

    if (input.discoveredEndpointId) {
      const endpoint = this.discoveredCache.get(input.discoveredEndpointId)
      if (!endpoint) {
        throw makeError(
          'DISCOVERED_ENDPOINT_NOT_FOUND',
          'Discovered browser endpoint not found; please re-run auto-discovery.',
          404,
        )
      }
      if (input.profileId) {
        const maybeProfile = await this.profileStore.getEffectiveProfile(
          input.accountId,
          input.profileId,
          input.policy,
        )
        if (maybeProfile && maybeProfile.enabled) {
          profile = maybeProfile
          meshZoneIds = maybeProfile.meshZoneIds
          meshAccessLevel = maybeProfile.meshAccessLevel ?? 'comment-inspect'
          targetNodeId = maybeProfile.targetNodeId
        }
      }
      wsUrl = endpoint.wsUrl
      isDevToolsActivePort = endpoint.source === 'devtools-active-port'
      mode = 'auto-discover'
      profileName = endpoint.browserName
      accountLabel = endpoint.accountLabel ?? (profile && !profile.incognito ? profile.accountLabel : undefined)
      accountAvatarUrl = endpoint.accountAvatarUrl
        ?? (profile && !profile.incognito ? profile.accountAvatarUrl : undefined)
    } else {
      if (!input.profileId) {
        throw makeError('PROFILE_OR_ENDPOINT_REQUIRED', 'Specify profileId or discoveredEndpointId.', 400)
      }
      profile = await this.profileStore.getEffectiveProfile(input.accountId, input.profileId, input.policy)
      if (!profile) {
        throw makeError('PROFILE_NOT_FOUND', `Browser profile "${input.profileId}" not found.`, 404)
      }
      if (!profile.enabled) {
        throw makeError('PROFILE_DISABLED', `Browser profile "${profile.id}" is disabled.`, 409)
      }
      mode = profile.mode
      profileName = profile.name
      meshZoneIds = profile.meshZoneIds
      meshAccessLevel = profile.meshAccessLevel ?? 'disabled'
      targetNodeId = profile.targetNodeId
      if (!profile.incognito) {
        accountLabel = profile.accountLabel
        accountAvatarUrl = profile.accountAvatarUrl
      }

      if (profile.mode === 'auto-discover') {
        const passiveFound = await this.discoverFn({
          extraUserDataDirs: profile.autoDiscoverPaths,
          probePorts: profile.autoDiscoverPorts,
          probeNetwork: false,
        })
        const endpoints = passiveFound.length > 0
          ? passiveFound
          : await this.discoverFn({
            extraUserDataDirs: profile.autoDiscoverPaths,
            probePorts: profile.autoDiscoverPorts,
          })
        for (const ep of endpoints) {
          this.discoveredCache.set(ep.id, ep)
        }
        const first = endpoints[0]
        if (!first) {
          throw makeError(
            'NO_RUNNING_CHROME_FOUND',
            'No running Chrome with remote debugging was discovered. Enable chrome://inspect/#remote-debugging first.',
            404,
          )
        }
        wsUrl = first.wsUrl
        isDevToolsActivePort = first.source === 'devtools-active-port'
        accountLabel = first.accountLabel ?? accountLabel
        accountAvatarUrl = first.accountAvatarUrl ?? accountAvatarUrl
      } else if (profile.mode === 'manual-cdp') {
        if (!profile.cdpUrl) {
          throw makeError('CDP_URL_REQUIRED', `Profile "${profile.id}" has no configured cdpUrl.`, 400)
        }
        wsUrl = await this.resolveDebuggerWsUrl(profile.cdpUrl)
      } else {
        const launched = await this.processManager.launch({
          launchConfig: profile.launchConfig,
          policy: input.policy,
        })
        wsUrl = launched.instance.wsUrl
        managedInstanceId = launched.instance.instanceId
        managedPid = launched.instance.pid
        webrtcExtensionDir = launched.instance.webrtcExtensionDir
      }
    }

    const { session, reused } = await this.connectionPool.acquire({
      wsUrl,
      isDevToolsActivePort,
      passive: input.passive,
      forceRetry: input.forceRetry,
      connect: async () => {
        const sessionId = `bs-${randomUUID().slice(0, 12)}`
        const client = this.cdpClientFactory(wsUrl)
        try {
          await client.connect()
        } catch (err) {
          if (managedInstanceId) {
            await this.processManager.stop(managedInstanceId).catch(() => {})
          }
          throw makeError('CDP_CONNECT_FAILED', err instanceof Error ? err.message : 'Failed to connect CDP', 502)
        }

        const version = await client.getBrowserVersion().catch(() => ({ product: undefined }))
        let targets = await client.listTargets().catch(() => [])
        if (targets.length === 0) {
          const createdId = await client
            .createTarget(normalizedInitialUrl ?? profile?.launchConfig?.startUrl ?? 'about:blank')
            .catch(() => undefined)
          if (createdId) {
            targets = await client.listTargets(createdId).catch(() => [])
          }
        }
        const primary = targets[0]
        if (primary) {
          await client.attachToTarget(primary.targetId).catch(() => {})
        }

        const created: ActiveBrowserSession = {
          sessionId,
          ownerAccountId: input.accountId,
          wsUrl,
          isDevToolsActivePort,
          profileId: profile?.id,
          profileName,
          mode,
          status: 'connected',
          client,
          activeTargetId: primary?.targetId,
          activeUrl: primary?.url,
          activeTitle: primary?.title,
          targetOrder: targets.map(t => t.targetId),
          accountLabel,
          accountAvatarUrl,
          targetNodeId: targetNodeId ?? this.meshBridge.localNodeId,
          meshDeviceId: `browser:${sessionId}`,
          meshZoneIds,
          meshAccessLevel,
          browserVersion: version.product,
          managedInstanceId,
          managedPid,
          ...(webrtcExtensionDir ? { webrtcExtensionDir } : {}),
          viewportMode: profile?.viewportMode ?? 'fit-pane',
          activeScreencasts: new Set(),
          viewportRebinders: new Set(),
          createdAt: new Date().toISOString(),
          conversationId: input.conversationId?.trim() || undefined,
          paneId: input.paneId?.trim() || undefined,
        }
        this.sessions.set(sessionId, created)
        this.syncMeshProjection(created)
        this.emitActivity(created, {
          action: 'pane_open',
          summary: `Opened browser session "${profileName}"`,
          url: created.activeUrl,
          metadata: { mode, profileId: profile?.id },
        })

        client.once('close', () => {
          this.connectionPool.releaseSession(wsUrl, sessionId)
          created.webrtcBridge?.dispose()
          if (created.status !== 'closed') {
            created.status = 'closed'
            this.meshBridge.unregisterBrowserEndpoint(sessionId)
            this.sessions.delete(sessionId)
          }
        })

        return Object.assign(created, {
          isConnected: () => created.client.isConnected,
          toSummary: () => toPublicSession(created),
        })
      },
    })

    if (normalizedInitialUrl && !urlsEffectivelyMatch(session.activeUrl, normalizedInitialUrl)) {
      const activeLower = (session.activeUrl ?? '').trim().toLowerCase()
      const isBlankInitialTab = !reused
        && Boolean(session.activeTargetId)
        && (!activeLower || activeLower === 'about:blank' || activeLower.startsWith('chrome://newtab'))
      if (isBlankInitialTab && session.activeTargetId) {
        await session.client.navigate(session.activeTargetId, normalizedInitialUrl).catch(() => {})
        session.activeUrl = normalizedInitialUrl
        this.syncMeshProjection(session)
      } else {
        await this.createTarget(session.sessionId, normalizedInitialUrl).catch(async () => {
          if (session.activeTargetId) {
            await session.client.navigate(session.activeTargetId, normalizedInitialUrl)
            session.activeUrl = normalizedInitialUrl
            this.syncMeshProjection(session)
          }
        })
        if (!session.activeUrl || session.activeUrl === 'about:blank') {
          session.activeUrl = normalizedInitialUrl
          this.syncMeshProjection(session)
        }
      }
    }

    return toPublicSession(session)
  }

  async stopSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    session.status = 'closed'
    session.webrtcBridge?.dispose()
    this.connectionPool.releaseSession(session.wsUrl, sessionId)
    this.sessions.delete(sessionId)
    this.meshBridge.unregisterBrowserEndpoint(sessionId)
    this.emitActivity(session, {
      action: 'session_stop',
      summary: `Closed browser session "${session.profileName}"`,
      url: session.activeUrl,
    })
    await session.client.close().catch(() => {})
    if (session.managedInstanceId) {
      await this.processManager.stop(session.managedInstanceId).catch(() => {})
    }
    return true
  }

  private applyOrderedTargets(
    session: ActiveBrowserSession,
    rawTargets: readonly CdpTargetInfo[],
    appendedTargetIds?: readonly string[],
  ): readonly CdpTargetInfo[] {
    return applyOrderedSessionTargets(session, rawTargets, this.faviconCache, this.now(), appendedTargetIds)
  }

  async listTargets(sessionId: string, appendedTargetIds?: readonly string[]): Promise<readonly CdpTargetInfo[]> {
    const session = this.requireSession(sessionId)
    const rawTargets = await session.client.listTargets(session.activeTargetId)
    const targets = this.applyOrderedTargets(session, rawTargets, appendedTargetIds)
    const active = targets.find(t => t.targetId === session.activeTargetId) ?? targets[0]
    if (active) {
      session.activeTargetId = active.targetId
      session.activeUrl = active.url
      session.activeTitle = active.title
      this.syncMeshProjection(session)
    }
    return targets
  }

  async createTarget(sessionId: string, url = 'about:blank'): Promise<readonly CdpTargetInfo[]> {
    const session = this.requireSession(sessionId)
    const targetId = await session.client.createTarget(url)
    session.activeTargetId = targetId
    await session.client.activateTarget(targetId).catch(() => {})
    await session.client.attachToTarget(targetId)
    return await this.listTargets(sessionId, [targetId])
  }

  async activateTarget(sessionId: string, targetId: string): Promise<readonly CdpTargetInfo[]> {
    const session = this.requireSession(sessionId)
    await session.client.activateTarget(targetId)
    await session.client.attachToTarget(targetId)
    session.activeTargetId = targetId
    return await this.listTargets(sessionId)
  }

  async closeTarget(sessionId: string, targetId: string): Promise<readonly CdpTargetInfo[]> {
    const session = this.requireSession(sessionId)
    await session.client.closeTarget(targetId)
    if (session.activeTargetId === targetId) {
      session.activeTargetId = undefined
    }
    return await this.listTargets(sessionId)
  }

  async navigate(
    sessionId: string,
    input: {
      readonly action: 'goto' | 'back' | 'forward' | 'reload'
      readonly url?: string | undefined
      readonly targetId?: string | undefined
      readonly context?: BrowserCdpActionContext | undefined
    },
  ): Promise<{ readonly ok: true; readonly activeUrl?: string | undefined }> {
    const session = this.requireSession(sessionId)
    const targetId = input.targetId ?? session.activeTargetId
    if (!targetId) throw makeError('NO_ACTIVE_TARGET', 'No active page target in browser session.', 409)

    if (input.action === 'goto') {
      if (!input.url) throw makeError('URL_REQUIRED', 'url is required for goto navigation.', 400)
      const parsed = parseNavigableUrl(input.url)
      if (!parsed.ok) {
        if (parsed.reason === 'empty') {
          throw makeError('URL_REQUIRED', 'url is required for goto navigation.', 400)
        }
        if (parsed.reason === 'unsupported-scheme') {
          throw makeError('UNSUPPORTED_URL_SCHEME', 'Only http:, https:, and about: URLs are permitted.', 400)
        }
        throw makeError('INVALID_URL', 'Please provide a valid http(s) URL or hostname.', 400)
      }
      await session.client.navigate(targetId, parsed.url)
      session.activeUrl = parsed.url
      this.syncMeshProjection(session)
    } else if (input.action === 'back') {
      await session.client.goBack(targetId)
    } else if (input.action === 'forward') {
      await session.client.goForward(targetId)
    } else {
      await session.client.reload(targetId)
    }

    this.emitActivity(
      session,
      {
        action: input.action === 'goto' ? 'navigate' : input.action,
        summary: input.action === 'goto'
          ? `Navigated browser to ${session.activeUrl ?? input.url ?? 'page'}`
          : `Browser navigation: ${input.action}`,
        url: session.activeUrl,
        metadata: { targetId, navigationAction: input.action },
      },
      input.context,
    )

    return { ok: true, activeUrl: session.activeUrl }
  }

  registerViewportRebinder(
    sessionId: string,
    rebinder: (opts: {
      readonly mode: BrowserViewportMode
      readonly width?: number | undefined
      readonly height?: number | undefined
      readonly deviceScaleFactor?: number | undefined
      readonly targetId: string
    }) => Promise<void>,
  ): () => void {
    const session = this.sessions.get(sessionId)
    if (!session) return () => {}
    session.viewportRebinders.add(rebinder)
    return () => {
      session.viewportRebinders.delete(rebinder)
    }
  }

  async setViewport(
    sessionId: string,
    viewport: {
      readonly mode?: BrowserViewportMode | undefined
      readonly width?: number | undefined
      readonly height?: number | undefined
      readonly deviceScaleFactor?: number | undefined
      readonly pageScaleFactor?: number | undefined
      readonly targetId?: string | undefined
    },
  ): Promise<{ readonly mode: BrowserViewportMode }> {
    const session = this.requireSession(sessionId)
    const targetId = viewport.targetId ?? session.activeTargetId
    const mode: BrowserViewportMode = viewport.mode === 'native' ? 'native' : 'fit-pane'
    session.viewportMode = mode
    if (!targetId) return { mode }

    if (mode === 'native') {
      const nextKey = `native|${targetId}|${viewport.pageScaleFactor ?? ''}`
      if (session.lastViewportKey === nextKey) return { mode }
      session.lastViewportKey = nextKey
      await session.client.clearViewport(targetId)
      if (typeof viewport.pageScaleFactor === 'number' && Number.isFinite(viewport.pageScaleFactor)) {
        await session.client.setPageScaleFactor(targetId, viewport.pageScaleFactor).catch(() => {})
      }
      await Promise.all(
        [...session.viewportRebinders].map(fn => fn({ mode: 'native', targetId }).catch(() => {})),
      )
      return { mode }
    }

    const width = Math.max(320, Math.min(3840, Math.round(viewport.width ?? session.viewportWidth ?? 1280)))
    const height = Math.max(240, Math.min(2160, Math.round(viewport.height ?? session.viewportHeight ?? 800)))
    const rawDpr = Number(viewport.deviceScaleFactor ?? 1)
    const deviceScaleFactor = Number.isFinite(rawDpr) ? Math.max(1, Math.min(3, rawDpr)) : 1
    const nextKey = `fit-pane|${targetId}|${width}|${height}|${deviceScaleFactor}|${viewport.pageScaleFactor ?? ''}`
    if (session.lastViewportKey === nextKey) return { mode }
    session.lastViewportKey = nextKey
    session.viewportWidth = width
    session.viewportHeight = height
    await session.client.setViewport(targetId, { width, height, deviceScaleFactor })
    if (typeof viewport.pageScaleFactor === 'number' && Number.isFinite(viewport.pageScaleFactor)) {
      await session.client.setPageScaleFactor(targetId, viewport.pageScaleFactor).catch(() => {})
    }
    await Promise.all(
      [...session.viewportRebinders].map(fn =>
        fn({ mode: 'fit-pane', width, height, deviceScaleFactor, targetId }).catch(() => {})
      ),
    )
    return { mode }
  }

  async getFavicon(
    sessionId: string,
    options: { readonly targetId?: string | undefined } = {},
  ): Promise<FaviconFetchResult> {
    const session = this.requireSession(sessionId)
    const targetId = options.targetId ?? session.activeTargetId
    if (!targetId) return {}
    return await extractPageFavicon(session.client, targetId, {
      fetchImpl: this.fetchFn as typeof fetch,
      cache: this.faviconCache,
      now: this.now,
    })
  }

  async getThumbnail(
    sessionId: string,
    options: { readonly targetId?: string | undefined } = {},
  ): Promise<{ readonly thumbnailDataUrl?: string | undefined }> {
    const session = this.requireSession(sessionId)
    const targetId = options.targetId ?? session.activeTargetId
    if (!targetId) return {}
    return await captureCachedTargetThumbnail(session.client, targetId, this.thumbnailCache, this.now())
  }

  async listOpenWindows(options: {
    readonly accountId?: string | undefined
    readonly policy?: BrowserPolicyLike | undefined
  } = {}): Promise<readonly PublicOpenBrowserWindow[]> {
    let allowLocalDiscovery = true
    if (options.accountId && options.policy) {
      const resolved = await this.profileStore.resolveForAccount(options.accountId, options.policy).catch(() =>
        undefined
      )
      const autoProfile = resolved?.profiles.find(p => p.id === 'local-chrome-discover')
        ?? resolved?.profiles.find(p => p.mode === 'auto-discover')
      if (autoProfile && !autoProfile.enabled) allowLocalDiscovery = false
    }

    return await enumerateOpenBrowserWindows({
      sessions: [...this.sessions.values()].map(s => ({
        sessionId: s.sessionId,
        profileId: s.profileId,
        profileName: s.profileName,
        status: s.status,
        activeTargetId: s.activeTargetId,
        accountLabel: s.accountLabel,
        accountAvatarUrl: s.accountAvatarUrl,
        targetNodeId: s.targetNodeId,
        browserVersion: s.browserVersion,
        listTargets: async activeId => this.applyOrderedTargets(s, await s.client.listTargets(activeId)),
      })),
      localNodeId: this.meshBridge.localNodeId ?? 'self',
      allowLocalDiscovery,
      connectedWsUrls: this.connectionPool.getConnectedWsUrls(),
      passive: true,
      discoverFn: () => this.discoverFn({ probeNetwork: false }),
      cacheDiscovered: ep => this.discoveredCache.set(ep.id, ep),
      fetchFn: this.fetchFn,
      getCachedFavicon: query => getCachedTargetFavicon(this.faviconCache, { ...query, now: this.now() }),
      getCachedThumbnail: query => getCachedTargetThumbnail(this.thumbnailCache, query.targetId, this.now()),
    })
  }

  async inspect(
    sessionId: string,
    input: {
      readonly x: number
      readonly y: number
      readonly targetId?: string | undefined
      readonly context?: BrowserCdpActionContext | undefined
      readonly actor?: 'ai' | 'user' | undefined
    },
  ): Promise<BrowserInspectResult> {
    const session = this.requireSession(sessionId)
    const targetId = input.targetId ?? session.activeTargetId
    if (!targetId) throw makeError('NO_ACTIVE_TARGET', 'No active page target in browser session.', 409)
    const result = await inspectPoint(session.client, targetId, input.x, input.y)
    const targetLabel = result.textSnippet?.trim() || result.tagName
    this.emitActivity(
      session,
      {
        action: 'inspect_point',
        summary: `Inspected ${result.tagName}${result.selector ? ` (${result.selector})` : ''} at (${
          Math.round(input.x)
        }, ${Math.round(input.y)})`,
        url: result.sourceUrl || session.activeUrl,
        targetLabel,
        selector: result.selector,
        bounds: result.box,
        metadata: { tagName: result.tagName, id: result.id, x: input.x, y: input.y },
      },
      input.context,
    )
    const inspectActor = input.actor ?? input.context?.actor ?? 'user'
    if (inspectActor === 'ai') {
      const label = result.tagName ? `<${result.tagName}>` : undefined
      this.emitVisualEffect({
        ...(session.targetNodeId ? { nodeId: session.targetNodeId } : {}),
        paneType: 'browser-cdp',
        targetKey: session.sessionId,
        actor: 'ai',
        action: 'highlight',
        x: input.x,
        y: input.y,
        ...(session.viewportWidth ? { viewportWidth: session.viewportWidth } : {}),
        ...(session.viewportHeight ? { viewportHeight: session.viewportHeight } : {}),
        ...(result.box.width > 0 && result.box.height > 0 ? { box: result.box } : {}),
        ...(label ? { label } : {}),
      })
    }
    return result
  }

  async screenshot(
    sessionId: string,
    input: {
      readonly box?: ViewportBox | undefined
      readonly format?: 'jpeg' | 'png' | 'webp' | undefined
      readonly targetId?: string | undefined
      readonly context?: BrowserCdpActionContext | undefined
    } = {},
  ): Promise<BrowserScreenshotResult> {
    const session = this.requireSession(sessionId)
    const targetId = input.targetId ?? session.activeTargetId
    if (!targetId) throw makeError('NO_ACTIVE_TARGET', 'No active page target in browser session.', 409)
    const shot = await captureAnnotatedRegion(session.client, targetId, {
      box: input.box,
      format: input.format,
    })
    this.emitActivity(
      session,
      {
        action: 'screenshot',
        summary: input.box
          ? `Captured annotated region screenshot (${Math.round(input.box.width)}×${Math.round(input.box.height)})`
          : 'Captured browser page screenshot for review',
        url: session.activeUrl,
        bounds: input.box,
        metadata: { format: shot.format },
      },
      input.context,
    )
    return shot
  }

  async interact(
    sessionId: string,
    action: BrowserLightInteractAction,
    targetId?: string,
    context?: BrowserCdpActionContext,
  ): Promise<void> {
    const session = this.requireSession(sessionId)
    const resolvedTargetId = targetId ?? session.activeTargetId
    if (!resolvedTargetId) throw makeError('NO_ACTIVE_TARGET', 'No active page target in browser session.', 409)
    await performLightInteraction(session.client, resolvedTargetId, action)
    if (
      !context?.skipActivityLog
      && action.kind !== 'scroll'
      && action.kind !== 'hover'
      && action.kind !== 'mouseDown'
      && action.kind !== 'mouseUp'
    ) {
      const normalizedAction = action.kind === 'pressKey'
        ? 'press_key'
        : action.kind === 'insertText'
        ? 'insert_text'
        : action.kind
      const summary = action.kind === 'click'
        ? `Clicked browser viewport at (${Math.round(action.x)}, ${Math.round(action.y)})`
        : action.kind === 'pressKey'
        ? `Pressed key "${action.key}" in browser`
        : `Typed ${action.text.length} character(s) into focused browser element`
      this.emitActivity(
        session,
        {
          action: normalizedAction,
          summary,
          url: session.activeUrl,
          metadata: action.kind === 'insertText'
            ? { length: action.text.length }
            : action.kind === 'pressKey'
            ? { key: action.key }
            : { x: action.x, y: action.y },
        },
        context,
      )
    }
    emitBrowserInteractionVisualEffect(this.emitVisualEffect, session, action, context?.actor ?? 'user')
    if (action.kind !== 'hover') {
      for (const sc of session.activeScreencasts) {
        if (sc.targetId === resolvedTargetId) {
          void sc.captureNow({ onlyIfIdle: true, liveIdleThresholdMs: 350 }).catch(() => {})
        }
      }
    }
  }

  async hoverAndResolveCursor(
    sessionId: string,
    input: {
      readonly x: number
      readonly y: number
      readonly targetId?: string | undefined
      readonly dispatchMouseMove?: boolean | undefined
      readonly skipCursorProbe?: boolean | undefined
    },
  ): Promise<SafeBrowserCursor | undefined> {
    const session = this.sessions.get(sessionId)
    if (!session || session.status === 'closed') return 'default'
    const resolvedTargetId = input.targetId ?? session.activeTargetId
    if (!resolvedTargetId) return 'default'
    if (input.dispatchMouseMove) {
      // Fire-and-forget mouseMoved so hover never blocks cursor resolution or subsequent input events.
      void performLightInteraction(session.client, resolvedTargetId, {
        kind: 'hover',
        x: input.x,
        y: input.y,
      }).catch(() => {})
    }
    if (input.skipCursorProbe) return undefined
    return await session.client.queryCursorAtPoint(resolvedTargetId, input.x, input.y)
  }

  async probeFocusedInputRect(sessionId: string, targetId?: string): Promise<BrowserFocusedInputRect> {
    const session = this.sessions.get(sessionId)
    if (!session || session.status === 'closed') return EMPTY_FOCUSED_INPUT_RECT
    const resolvedTargetId = targetId ?? session.activeTargetId
    if (!resolvedTargetId) return EMPTY_FOCUSED_INPUT_RECT
    return await session.client.probeFocusedInputRect(resolvedTargetId)
  }

  async startScreencast(
    sessionId: string,
    onFrame: (frame: ScreencastFramePayload) => void | Promise<void>,
    options: ScreencastOptions & { readonly targetId?: string | undefined } = {},
  ): Promise<ScreencastHandle> {
    const session = this.requireSession(sessionId)
    const targetId = options.targetId ?? session.activeTargetId
    if (!targetId) throw makeError('NO_ACTIVE_TARGET', 'No active page target in browser session.', 409)
    const frameHook = this.observabilityHooks?.onFrame
    const wrappedOnFrame = async (frame: ScreencastFramePayload) => {
      if (frame.deviceWidth > 0 && frame.deviceHeight > 0) {
        session.viewportWidth = frame.deviceWidth
        session.viewportHeight = frame.deviceHeight
      }
      await onFrame(frame)
      if (frameHook) {
        void Promise.resolve(frameHook({
          sessionId: session.sessionId,
          accountId: session.ownerAccountId,
          paneId: session.paneId || `browser-cdp:${session.sessionId}`,
          paneType: 'browser-cdp',
          frame,
        })).catch(() => undefined)
      }
    }
    const handle = await session.client.startScreencast(targetId, sessionId, wrappedOnFrame, options)
    session.activeScreencasts.add(handle)
    return {
      ...handle,
      stop: async () => {
        session.activeScreencasts.delete(handle)
        await handle.stop()
      },
    }
  }

  /**
   * Ensure the bundled MV3 WebRTC companion extension is loaded on a Managed Chrome session
   * and return a ready signaling bridge (returns `{ available: false }` cleanly on unsupported browsers).
   */
  async prepareWebRtcCompanion(
    sessionId: string,
    targetId?: string,
  ): Promise<
    | { readonly available: true; readonly bridge: WebRtcCompanionBridge; readonly targetUrl?: string | undefined }
    | { readonly available: false; readonly reason: string }
  > {
    const session = this.sessions.get(sessionId)
    if (!session || session.status === 'closed') return { available: false, reason: 'session-not-found' }
    if (session.mode !== 'managed-launch') return { available: false, reason: 'not-managed-chrome' }
    const targetUrl = await this.resolveTargetUrl(session, targetId)
    if (!isWebRtcCapturableUrl(targetUrl)) return { available: false, reason: 'restricted-url' }
    const extensionDir = session.webrtcExtensionDir ?? resolveBundledWebRtcExtensionDir()
    if (!extensionDir) return { available: false, reason: 'extension-dir-missing' }
    if (!session.webrtcBridge) {
      session.webrtcBridge = new WebRtcCompanionBridge(session.client)
    }
    const loaded = await session.webrtcBridge.ensureLoaded(extensionDir)
    if (!loaded.available) {
      return { available: false, reason: loaded.reason ?? 'extension-load-failed' }
    }
    return { available: true, bridge: session.webrtcBridge, targetUrl }
  }

  private async resolveTargetUrl(session: ActiveBrowserSession, targetId?: string): Promise<string | undefined> {
    const resolvedId = targetId ?? session.activeTargetId
    const targets = await session.client.listTargets(resolvedId).catch(() => [])
    const matched = targets.find(t => t.targetId === resolvedId) ?? targets[0]
    return matched?.url ?? session.activeUrl
  }

  sendWebRtcSignal(sessionId: string, signal: WebRtcCompanionInboundSignal): Promise<boolean> {
    const bridge = this.sessions.get(sessionId)?.webrtcBridge
    return bridge ? bridge.sendSignal(signal) : Promise.resolve(false)
  }

  registerWebRtcListener(
    sessionId: string,
    streamKey: string,
    listener: (signal: WebRtcCompanionOutboundSignal) => void,
  ): () => void {
    const bridge = this.sessions.get(sessionId)?.webrtcBridge
    return bridge ? bridge.registerStream(streamKey, listener) : () => {}
  }

  getFirstSessionId(): string | undefined {
    return this.sessions.keys().next().value
  }

  private async executeMeshCapabilityAction(
    action: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    return await dispatchBrowserCdpMeshAction(this, action, params)
  }

  async close(): Promise<void> {
    const ids = [...this.sessions.keys()]
    await Promise.all(ids.map(id => this.stopSession(id)))
    this.connectionPool.clear()
    await this.processManager.stopAll()
    this.meshBridge.dispose()
  }
}

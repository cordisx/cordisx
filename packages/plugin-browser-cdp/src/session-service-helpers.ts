import type {
  BrowserMeshAccessLevel,
  BrowserProfileMode,
  BrowserViewportMode,
  BrowserVisualEffectInput,
  CdpTargetInfo,
  PublicBrowserSessionSummary,
} from './types.js'
import type { CdpClient, CdpTargetCreatedEvent, CdpTargetDestroyedEvent, ScreencastHandle } from './cdp-client.js'
import { type FaviconCache, getCachedTargetFavicon } from './favicon-fetcher.js'
import { reconcileStableTargetOrder } from './target-order.js'
import { isWebRtcCapturableUrl, resolveBundledWebRtcExtensionDir, WebRtcCompanionBridge } from './webrtc-companion.js'

export interface BrowserTargetSwitchedEvent {
  readonly targetId: string
  readonly url: string
  readonly title: string
  readonly targets: readonly CdpTargetInfo[]
  readonly reason: 'target-created' | 'create-target'
  readonly openerId?: string | undefined
}

export interface BrowserTargetSwitchRegistration {
  readonly getCurrentTargetId: () => string | undefined
  readonly onSwitch: (event: BrowserTargetSwitchedEvent) => void | Promise<void>
}

export interface ActiveBrowserSession {
  readonly sessionId: string
  readonly ownerAccountId: string
  readonly wsUrl: string
  readonly isDevToolsActivePort: boolean
  readonly profileId?: string | undefined
  readonly profileName: string
  readonly mode: BrowserProfileMode
  status: 'connecting' | 'connected' | 'closed' | 'error'
  readonly client: CdpClient
  activeTargetId?: string | undefined
  activeUrl?: string | undefined
  activeTitle?: string | undefined
  targetOrder: string[]
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly targetNodeId?: string | undefined
  readonly meshDeviceId?: string | undefined
  readonly meshZoneIds?: readonly string[] | undefined
  readonly meshAccessLevel: BrowserMeshAccessLevel
  browserVersion?: string | undefined
  readonly managedInstanceId?: string | undefined
  readonly managedPid?: number | undefined
  readonly webrtcExtensionDir?: string | undefined
  webrtcBridge?: WebRtcCompanionBridge | undefined
  viewportWidth?: number | undefined
  viewportHeight?: number | undefined
  viewportMode: BrowserViewportMode
  lastViewportKey?: string | undefined
  readonly activeScreencasts: Set<ScreencastHandle>
  readonly viewportRebinders: Set<
    (opts: {
      readonly mode: BrowserViewportMode
      readonly width?: number | undefined
      readonly height?: number | undefined
      readonly deviceScaleFactor?: number | undefined
      readonly targetId: string
    }) => Promise<void>
  >
  readonly targetSwitchListeners: Set<BrowserTargetSwitchRegistration>
  readonly targetLifecycleCleanups: Set<() => void>
  readonly createdAt: string
  conversationId?: string | undefined
  paneId?: string | undefined
  error?: string | undefined
}

const GLOBAL_PANE_EFFECTS_HUB_SYMBOL = Symbol.for('cordisx.paneEffectsHub.v1')

interface GlobalPaneEffectsHubLike {
  emit?(input: BrowserVisualEffectInput): unknown
}

export function defaultEmitVisualEffect(input: BrowserVisualEffectInput): void {
  const hub = (globalThis as Record<PropertyKey, unknown>)[GLOBAL_PANE_EFFECTS_HUB_SYMBOL] as
    | GlobalPaneEffectsHubLike
    | undefined
  hub?.emit?.(input)
}

export function makeSessionError(
  code: string,
  message: string,
  status = 400,
): Error & { code: string; status: number } {
  const err = new Error(message) as Error & { code: string; status: number }
  err.code = code
  err.status = status
  return err
}

export function toPublicSession(session: ActiveBrowserSession): PublicBrowserSessionSummary {
  return {
    sessionId: session.sessionId,
    profileId: session.profileId,
    profileName: session.profileName,
    mode: session.mode,
    status: session.status,
    activeTargetId: session.activeTargetId,
    activeUrl: session.activeUrl,
    activeTitle: session.activeTitle,
    ...(session.accountLabel ? { accountLabel: session.accountLabel } : {}),
    ...(session.accountAvatarUrl ? { accountAvatarUrl: session.accountAvatarUrl } : {}),
    viewportMode: session.viewportMode,
    targetNodeId: session.targetNodeId,
    meshDeviceId: session.meshDeviceId,
    browserVersion: session.browserVersion,
    managedPid: session.managedPid,
    createdAt: session.createdAt,
    error: session.error,
  }
}

/**
 * Reconcile stable per-session target ordering and enrich each target with any already-cached
 * favicon from the server-side `FaviconCache` (0ms hit, zero extra CDP/network calls).
 */
export function applyOrderedSessionTargets(
  session: ActiveBrowserSession,
  rawTargets: readonly CdpTargetInfo[],
  faviconCache: FaviconCache,
  nowMs: number,
  appendedTargetIds?: readonly string[],
): readonly CdpTargetInfo[] {
  const { ordered, nextOrder } = reconcileStableTargetOrder(session.targetOrder, rawTargets, appendedTargetIds)
  session.targetOrder = [...nextOrder]
  return ordered.map(target => {
    if (target.faviconDataUrl) return target
    const cached = getCachedTargetFavicon(faviconCache, {
      targetId: target.targetId,
      url: target.url,
      now: nowMs,
    })
    return cached ? { ...target, faviconDataUrl: cached } : target
  })
}

/**
 * Notify matching WS stream subscribers that the session switched to a newly opened page target.
 * When `matchTargetId` is specified, prefers streams viewing that target (falling back to all streams
 * only when `fallbackToAll` is true, e.g. explicit `createTarget`).
 */
export function notifySessionTargetSwitched(
  session: ActiveBrowserSession,
  event: BrowserTargetSwitchedEvent,
  options: { readonly matchTargetId?: string | undefined; readonly fallbackToAll?: boolean | undefined } = {},
): void {
  const listeners = [...session.targetSwitchListeners]
  if (listeners.length === 0) return
  const matched = options.matchTargetId
    ? listeners.filter(entry => entry.getCurrentTargetId() === options.matchTargetId)
    : listeners
  const recipients = matched.length > 0 ? matched : (options.fallbackToAll ? listeners : [])
  for (const entry of recipients) {
    void Promise.resolve(entry.onSwitch(event)).catch(() => {})
  }
}

/**
 * Wire `Target.targetCreated` & `Target.targetDestroyed` on a session's CDP client so
 * `target="_blank"` / `window.open()` pages whose `openerId` matches an active stream
 * automatically activate, rebind the WS stream, and broadcast `targetSwitched`.
 */
export function wireSessionTargetLifecycle(
  session: ActiveBrowserSession,
  hooks: {
    readonly refreshTargets: (appendedTargetIds?: readonly string[]) => Promise<readonly CdpTargetInfo[]>
    readonly applyOrderedTargets: (
      rawTargets: readonly CdpTargetInfo[],
      appendedTargetIds?: readonly string[],
    ) => readonly CdpTargetInfo[]
    readonly syncMeshProjection: () => void
  },
): void {
  const isClosed = () => session.status === 'closed'

  if (typeof session.client.onTargetCreated === 'function') {
    const offCreated = session.client.onTargetCreated((event: CdpTargetCreatedEvent) => {
      if (isClosed() || !event.openerId) return
      const listeners = [...session.targetSwitchListeners]
      const matchedListeners = listeners.filter(entry => entry.getCurrentTargetId() === event.openerId)
      if (matchedListeners.length === 0 && session.activeTargetId !== event.openerId) {
        return
      }
      void (async () => {
        if (isClosed()) return
        session.activeTargetId = event.targetId
        session.activeUrl = event.url
        session.activeTitle = event.title
        await session.client.activateTarget(event.targetId).catch(() => {})
        await session.client.attachToTarget(event.targetId).catch(() => {})
        if (isClosed()) return
        let targets = await hooks.refreshTargets([event.targetId]).catch(() => [] as readonly CdpTargetInfo[])
        if (!targets.some(t => t.targetId === event.targetId)) {
          const synthesized: CdpTargetInfo = {
            targetId: event.targetId,
            type: 'page',
            title: event.title,
            url: event.url,
            attached: true,
            active: true,
          }
          const merged = [
            ...targets.map(t => (t.active ? { ...t, active: false } : t)),
            synthesized,
          ]
          targets = hooks.applyOrderedTargets(merged, [event.targetId])
          session.activeTargetId = event.targetId
          session.activeUrl = event.url
          session.activeTitle = event.title
        }
        hooks.syncMeshProjection()
        const switchedTarget = targets.find(t => t.targetId === event.targetId)
        notifySessionTargetSwitched(
          session,
          {
            targetId: event.targetId,
            url: switchedTarget?.url ?? event.url,
            title: switchedTarget?.title ?? event.title,
            targets,
            reason: 'target-created',
            openerId: event.openerId,
          },
          { matchTargetId: event.openerId, fallbackToAll: false },
        )
      })().catch(() => {})
    })
    session.targetLifecycleCleanups.add(offCreated)
  }

  if (typeof session.client.onTargetDestroyed === 'function') {
    const offDestroyed = session.client.onTargetDestroyed((event: CdpTargetDestroyedEvent) => {
      if (session.status === 'closed') return
      session.targetOrder = session.targetOrder.filter(id => id !== event.targetId)
      if (session.activeTargetId === event.targetId) {
        session.activeTargetId = undefined
      }
    })
    session.targetLifecycleCleanups.add(offDestroyed)
  }
}

export function disposeSessionTargetLifecycle(session: ActiveBrowserSession): void {
  for (const cleanup of session.targetLifecycleCleanups) {
    cleanup()
  }
  session.targetLifecycleCleanups.clear()
  session.targetSwitchListeners.clear()
}

export async function prepareSessionWebRtcCompanion(
  session: ActiveBrowserSession | undefined,
  targetId?: string,
): Promise<
  | { readonly available: true; readonly bridge: WebRtcCompanionBridge; readonly targetUrl?: string | undefined }
  | { readonly available: false; readonly reason: string }
> {
  if (!session || session.status === 'closed') return { available: false, reason: 'session-not-found' }
  if (session.mode !== 'managed-launch') return { available: false, reason: 'not-managed-chrome' }
  const resolvedId = targetId ?? session.activeTargetId
  const targets = await session.client.listTargets(resolvedId).catch(() => [])
  const matched = targets.find(t => t.targetId === resolvedId) ?? targets[0]
  const targetUrl = matched?.url ?? session.activeUrl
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

export async function applySessionViewport(
  session: ActiveBrowserSession,
  viewport: {
    readonly mode?: BrowserViewportMode | undefined
    readonly width?: number | undefined
    readonly height?: number | undefined
    readonly deviceScaleFactor?: number | undefined
    readonly pageScaleFactor?: number | undefined
    readonly targetId?: string | undefined
  },
): Promise<{ readonly mode: BrowserViewportMode }> {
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

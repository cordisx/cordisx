import type {
  BrowserMeshAccessLevel,
  BrowserProfileMode,
  BrowserViewportMode,
  BrowserVisualEffectInput,
  CdpTargetInfo,
  PublicBrowserSessionSummary,
} from './types.js'
import type { CdpClient, ScreencastHandle } from './cdp-client.js'
import { type FaviconCache, getCachedTargetFavicon } from './favicon-fetcher.js'
import { reconcileStableTargetOrder } from './target-order.js'
import type { WebRtcCompanionBridge } from './webrtc-companion.js'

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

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
import { pickFallbackTargetAfterClose, reconcileStableTargetOrder } from './target-order.js'
import { parseNavigableUrl } from './url-utils.js'
import { isWebRtcCapturableUrl, resolveBundledWebRtcExtensionDir, WebRtcCompanionBridge } from './webrtc-companion.js'

export interface BrowserTargetSwitchedEvent {
  readonly targetId: string
  readonly url: string
  readonly title: string
  readonly targets: readonly CdpTargetInfo[]
  readonly reason: 'target-created' | 'create-target' | 'activate-target' | 'target-closed' | 'target-destroyed'
  readonly openerId?: string | undefined
}

export interface BrowserTargetDestroyedEvent {
  readonly targetId: string
  readonly targets: readonly CdpTargetInfo[]
}

export interface BrowserTargetSwitchRegistration {
  readonly getCurrentTargetId: () => string | undefined
  readonly onSwitch: (event: BrowserTargetSwitchedEvent) => void | Promise<void>
  readonly onDestroyed?: ((event: BrowserTargetDestroyedEvent) => void | Promise<void>) | undefined
}

export interface ActiveBrowserSession {
  readonly sessionId: string
  readonly ownerAccountId: string
  readonly wsUrl: string
  readonly isDevToolsActivePort: boolean
  readonly profileId?: string | undefined
  readonly profileName: string
  readonly mode: BrowserProfileMode
  readonly headless: boolean
  status: 'connecting' | 'connected' | 'closed' | 'error'
  readonly client: CdpClient
  activeTargetId?: string | undefined
  activeUrl?: string | undefined
  activeTitle?: string | undefined
  targetOrder: string[]
  readonly targetOpeners: Map<string, string>
  readonly closingTargetIds: Set<string>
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

/**
 * Whether routine tab operations may invoke CDP `Target.activateTarget` (which foregrounds
 * the host Chrome OS window and steals focus on macOS/Windows/Linux).
 * Only headless managed-launch sessions have no OS window to steal focus; attached and headed
 * sessions remain focus-safe unless the caller explicitly requests `bringToFront: true`.
 */
export function shouldActivateOsTarget(
  session: Pick<ActiveBrowserSession, 'mode' | 'headless'>,
  options?: { readonly bringToFront?: boolean | undefined },
): boolean {
  if (options?.bringToFront) return true
  return session.mode === 'managed-launch' && session.headless === true
}

/**
 * Prepare a target for viewing/interaction without stealing OS window focus on headed/attached Chrome.
 * - Releases focus emulation on `previousTargetId` if no active screencast still views it.
 * - Calls `Target.activateTarget` only for headless managed-launch sessions (or explicit `bringToFront: true`).
 * - Attaches via `Target.attachToTarget` and enables `Emulation.setFocusEmulationEnabled(true)` on
 *   non-OS-activating sessions so background tabs continue emitting 60fps screencast frames and
 *   accepting hover/wheel/click/keyboard input smoothly.
 */
export async function prepareSessionTargetFocus(
  session: ActiveBrowserSession,
  targetId: string,
  options: {
    readonly previousTargetId?: string | undefined
    readonly bringToFront?: boolean | undefined
    readonly strictActivate?: boolean | undefined
  } = {},
): Promise<void> {
  const prevTargetId = options.previousTargetId
  if (prevTargetId && prevTargetId !== targetId) {
    const stillStreamed = [...session.activeScreencasts].some(sc => sc.targetId === prevTargetId)
    if (!stillStreamed && typeof session.client.setFocusEmulation === 'function') {
      await session.client.setFocusEmulation(prevTargetId, false).catch(() => {})
    }
  }
  const activateOs = shouldActivateOsTarget(session, options)
  if (activateOs) {
    if (options.strictActivate) {
      await session.client.activateTarget(targetId)
    } else {
      await session.client.activateTarget(targetId).catch(() => {})
    }
  }
  await session.client.attachToTarget(targetId)
  if (!activateOs && typeof session.client.setFocusEmulation === 'function') {
    await session.client.setFocusEmulation(targetId, true).catch(() => {})
  }
}

export function resolveSessionWebRtcAvailability(
  session: Pick<ActiveBrowserSession, 'mode' | 'webrtcExtensionDir'>,
): { readonly webrtcAvailable: boolean; readonly webrtcUnavailableReason?: string | undefined } {
  if (session.mode !== 'managed-launch') {
    return { webrtcAvailable: false, webrtcUnavailableReason: 'not-managed-chrome' }
  }
  const extensionDir = session.webrtcExtensionDir ?? resolveBundledWebRtcExtensionDir()
  if (!extensionDir) {
    return { webrtcAvailable: false, webrtcUnavailableReason: 'extension-dir-missing' }
  }
  return { webrtcAvailable: true }
}

export function toPublicSession(session: ActiveBrowserSession): PublicBrowserSessionSummary {
  const webrtcAvailability = resolveSessionWebRtcAvailability(session)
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
    webrtcAvailable: webrtcAvailability.webrtcAvailable,
    ...(webrtcAvailability.webrtcUnavailableReason
      ? { webrtcUnavailableReason: webrtcAvailability.webrtcUnavailableReason }
      : {}),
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

export function notifySessionTargetDestroyed(
  session: ActiveBrowserSession,
  event: BrowserTargetDestroyedEvent,
  options: { readonly matchTargetId?: string | undefined; readonly fallbackToAll?: boolean | undefined } = {},
): void {
  const listeners = [...session.targetSwitchListeners]
  if (listeners.length === 0) return
  const matched = options.matchTargetId
    ? listeners.filter(entry => entry.getCurrentTargetId() === options.matchTargetId)
    : listeners
  const recipients = matched.length > 0 ? matched : (options.fallbackToAll ? listeners : [])
  for (const entry of recipients) {
    if (entry.onDestroyed) {
      void Promise.resolve(entry.onDestroyed(event)).catch(() => {})
    }
  }
}

export async function stopSessionScreencastsForTarget(
  session: ActiveBrowserSession,
  targetId: string,
): Promise<void> {
  const matching = [...session.activeScreencasts].filter(sc => sc.targetId === targetId)
  for (const sc of matching) {
    session.activeScreencasts.delete(sc)
    await sc.stop().catch(() => {})
  }
}

/**
 * Trigger an immediate capture + a short post-paint follow-up capture on any active screencast
 * bound to `targetId` so `Page.reload` / `goto` / `back` / `forward` (including renderer swaps)
 * never leave the live canvas frozen on the pre-navigation frame.
 */
export function refreshSessionScreencastsAfterNavigation(
  session: ActiveBrowserSession,
  targetId: string,
): void {
  const matching = [...session.activeScreencasts].filter(sc => sc.targetId === targetId)
  for (const sc of matching) {
    void sc.captureNow({ onlyIfIdle: false }).catch(() => {})
    const timer = setTimeout(() => {
      if (session.status === 'closed' || !session.activeScreencasts.has(sc)) return
      void sc.captureNow({ onlyIfIdle: false }).catch(() => {})
    }, 180)
    timer.unref?.()
  }
}

export async function executeSessionNavigation(
  session: ActiveBrowserSession,
  input: {
    readonly action: 'goto' | 'back' | 'forward' | 'reload'
    readonly url?: string | undefined
    readonly targetId?: string | undefined
    readonly ignoreCache?: boolean | undefined
  },
  hooks: {
    readonly listTargets: () => Promise<readonly CdpTargetInfo[]>
    readonly syncMeshProjection: () => void
  },
): Promise<{ readonly targetId: string; readonly activeUrl?: string | undefined }> {
  let targetId = input.targetId ?? session.activeTargetId
  if (!targetId) {
    const targets = await hooks.listTargets().catch(() => [])
    targetId = session.activeTargetId ?? targets[0]?.targetId
  }
  if (!targetId) throw makeSessionError('NO_ACTIVE_TARGET', 'No active page target in browser session.', 409)

  if (input.action === 'goto') {
    if (!input.url) throw makeSessionError('URL_REQUIRED', 'url is required for goto navigation.', 400)
    const parsed = parseNavigableUrl(input.url)
    if (!parsed.ok) {
      if (parsed.reason === 'empty') {
        throw makeSessionError('URL_REQUIRED', 'url is required for goto navigation.', 400)
      }
      if (parsed.reason === 'unsupported-scheme') {
        throw makeSessionError('UNSUPPORTED_URL_SCHEME', 'Only http:, https:, and about: URLs are permitted.', 400)
      }
      throw makeSessionError('INVALID_URL', 'Please provide a valid http(s) URL or hostname.', 400)
    }
    await session.client.navigate(targetId, parsed.url)
    session.activeUrl = parsed.url
    hooks.syncMeshProjection()
  } else if (input.action === 'back') {
    await session.client.goBack(targetId)
  } else if (input.action === 'forward') {
    await session.client.goForward(targetId)
  } else {
    await session.client.reload(targetId, Boolean(input.ignoreCache))
  }

  refreshSessionScreencastsAfterNavigation(session, targetId)
  return { targetId, activeUrl: session.activeUrl }
}

export async function createSessionTarget(
  session: ActiveBrowserSession,
  url: string,
  hooks: {
    readonly listTargets: (appendedTargetIds?: readonly string[]) => Promise<readonly CdpTargetInfo[]>
    readonly syncMeshProjection: () => void
  },
): Promise<readonly CdpTargetInfo[]> {
  const prevActiveTargetId = session.activeTargetId
  const activateOs = shouldActivateOsTarget(session)
  const targetId = await session.client.createTarget(url, activateOs ? undefined : { background: true })
  session.activeTargetId = targetId
  await prepareSessionTargetFocus(session, targetId, { previousTargetId: prevActiveTargetId })
  const targets = await hooks.listTargets([targetId])
  const createdTarget = targets.find(t => t.targetId === targetId)
  if (!createdTarget) {
    session.activeTargetId = targetId
    session.activeUrl = url
    session.activeTitle = ''
    hooks.syncMeshProjection()
  }
  notifySessionTargetSwitched(
    session,
    {
      targetId,
      url: createdTarget?.url ?? url,
      title: createdTarget?.title ?? '',
      targets,
      reason: 'create-target',
    },
    { matchTargetId: prevActiveTargetId, fallbackToAll: true },
  )
  return targets
}

export async function activateSessionTarget(
  session: ActiveBrowserSession,
  targetId: string,
  hooks: { readonly listTargets: () => Promise<readonly CdpTargetInfo[]> },
  options?: { readonly bringToFront?: boolean | undefined },
): Promise<readonly CdpTargetInfo[]> {
  const prevActiveTargetId = session.activeTargetId
  await prepareSessionTargetFocus(session, targetId, {
    previousTargetId: prevActiveTargetId,
    bringToFront: options?.bringToFront,
    strictActivate: true,
  })
  session.activeTargetId = targetId
  const targets = await hooks.listTargets()
  if (prevActiveTargetId !== targetId) {
    const activeTarget = targets.find(t => t.targetId === targetId)
    notifySessionTargetSwitched(
      session,
      {
        targetId,
        url: activeTarget?.url ?? session.activeUrl ?? '',
        title: activeTarget?.title ?? session.activeTitle ?? '',
        targets,
        reason: 'activate-target',
      },
      { matchTargetId: prevActiveTargetId, fallbackToAll: true },
    )
  }
  return targets
}

const TARGET_CLOSE_POLL_TIMEOUT_MS = 250
const TARGET_CLOSE_POLL_INTERVAL_MS = 40

/**
 * Stop screencasts bound to `targetId`, close the target (waiting briefly until Chrome
 * destroys it so `listTargets` never returns the closing target), and auto-switch
 * active state + WS streams to the best fallback target (or clear active target when 0 remain).
 */
export async function closeSessionTarget(
  session: ActiveBrowserSession,
  targetId: string,
  hooks: {
    readonly applyOrderedTargets: (rawTargets: readonly CdpTargetInfo[]) => readonly CdpTargetInfo[]
    readonly syncMeshProjection: () => void
  },
): Promise<readonly CdpTargetInfo[]> {
  const previousOrder = [...session.targetOrder]
  const wasActive = session.activeTargetId === targetId
  const hasViewingStream = [...session.targetSwitchListeners].some(entry => entry.getCurrentTargetId() === targetId)
  const openerId = session.targetOpeners.get(targetId)
  session.closingTargetIds.add(targetId)

  let destroyedObserved = false
  let wakeDestroyed: (() => void) | undefined
  const offDestroyed = typeof session.client.onTargetDestroyed === 'function'
    ? session.client.onTargetDestroyed(event => {
      if (event.targetId === targetId) {
        destroyedObserved = true
        wakeDestroyed?.()
      }
    })
    : undefined

  try {
    await stopSessionScreencastsForTarget(session, targetId)
    await session.client.closeTarget(targetId)

    let rawTargets = await session.client.listTargets(wasActive ? undefined : session.activeTargetId).catch(() => [])
    if (rawTargets.some(t => t.targetId === targetId) && !destroyedObserved) {
      const deadline = Date.now() + TARGET_CLOSE_POLL_TIMEOUT_MS
      while (rawTargets.some(t => t.targetId === targetId) && !destroyedObserved && Date.now() < deadline) {
        const waitMs = Math.min(TARGET_CLOSE_POLL_INTERVAL_MS, Math.max(5, deadline - Date.now()))
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            wakeDestroyed = undefined
            resolve()
          }, waitMs)
          wakeDestroyed = () => {
            clearTimeout(timer)
            wakeDestroyed = undefined
            resolve()
          }
        })
        rawTargets = await session.client.listTargets(wasActive ? undefined : session.activeTargetId).catch(() => [])
      }
    }

    const filteredRaw = rawTargets.filter(t => t.targetId !== targetId)
    session.targetOpeners.delete(targetId)
    session.targetOrder = session.targetOrder.filter(id => id !== targetId)
    const ordered = hooks.applyOrderedTargets(filteredRaw)

    if (wasActive || hasViewingStream) {
      const fallback = pickFallbackTargetAfterClose(previousOrder, ordered, targetId, openerId)
      if (fallback) {
        await prepareSessionTargetFocus(session, fallback.targetId, { previousTargetId: targetId }).catch(() => {})
        session.activeTargetId = fallback.targetId
        session.activeUrl = fallback.url
        session.activeTitle = fallback.title
        const targets = ordered.map(t => ({ ...t, active: t.targetId === fallback.targetId }))
        hooks.syncMeshProjection()
        notifySessionTargetSwitched(
          session,
          {
            targetId: fallback.targetId,
            url: fallback.url,
            title: fallback.title,
            targets,
            reason: 'target-closed',
          },
          { matchTargetId: targetId, fallbackToAll: wasActive },
        )
        return targets
      }
      session.activeTargetId = undefined
      session.activeUrl = undefined
      session.activeTitle = undefined
      hooks.syncMeshProjection()
      notifySessionTargetDestroyed(
        session,
        { targetId, targets: [] },
        { matchTargetId: targetId, fallbackToAll: wasActive },
      )
      return []
    }

    const active = ordered.find(t => t.targetId === session.activeTargetId) ?? ordered[0]
    if (active) {
      session.activeTargetId = active.targetId
      session.activeUrl = active.url
      session.activeTitle = active.title
    } else {
      session.activeTargetId = undefined
      session.activeUrl = undefined
      session.activeTitle = undefined
    }
    hooks.syncMeshProjection()
    return ordered.map(t => ({ ...t, active: t.targetId === session.activeTargetId }))
  } finally {
    wakeDestroyed = undefined
    offDestroyed?.()
    session.closingTargetIds.delete(targetId)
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
      session.targetOpeners.set(event.targetId, event.openerId)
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
        await prepareSessionTargetFocus(session, event.targetId, { previousTargetId: event.openerId }).catch(() => {})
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
      if (session.closingTargetIds.has(event.targetId)) return
      const previousOrder = [...session.targetOrder]
      const openerId = session.targetOpeners.get(event.targetId)
      session.targetOpeners.delete(event.targetId)
      session.targetOrder = session.targetOrder.filter(id => id !== event.targetId)
      const wasActive = session.activeTargetId === event.targetId
      const hasViewingStream = [...session.targetSwitchListeners].some(
        entry => entry.getCurrentTargetId() === event.targetId,
      )
      if (!wasActive && !hasViewingStream) return
      if (wasActive) {
        session.activeTargetId = undefined
      }
      void (async () => {
        if (isClosed()) return
        await stopSessionScreencastsForTarget(session, event.targetId)
        const rawTargets = (await session.client.listTargets(session.activeTargetId).catch(() => []))
          .filter(t => t.targetId !== event.targetId)
        if (isClosed()) return
        const ordered = hooks.applyOrderedTargets(rawTargets)
        const fallback = pickFallbackTargetAfterClose(previousOrder, ordered, event.targetId, openerId)
        if (fallback) {
          await prepareSessionTargetFocus(session, fallback.targetId, { previousTargetId: event.targetId }).catch(
            () => {},
          )
          if (isClosed()) return
          session.activeTargetId = fallback.targetId
          session.activeUrl = fallback.url
          session.activeTitle = fallback.title
          const targets = ordered.map(t => ({ ...t, active: t.targetId === fallback.targetId }))
          hooks.syncMeshProjection()
          notifySessionTargetSwitched(
            session,
            {
              targetId: fallback.targetId,
              url: fallback.url,
              title: fallback.title,
              targets,
              reason: 'target-destroyed',
            },
            { matchTargetId: event.targetId, fallbackToAll: wasActive },
          )
        } else {
          session.activeTargetId = undefined
          session.activeUrl = undefined
          session.activeTitle = undefined
          hooks.syncMeshProjection()
          notifySessionTargetDestroyed(
            session,
            { targetId: event.targetId, targets: [] },
            { matchTargetId: event.targetId, fallbackToAll: wasActive },
          )
        }
      })().catch(() => {})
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

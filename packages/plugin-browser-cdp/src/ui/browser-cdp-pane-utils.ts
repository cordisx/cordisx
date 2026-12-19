import type { OverlayViewportRect } from 'cordisx/pane-effects/ui'
import type {
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  CdpTargetInfo,
  ConversationPaneIconLayer,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicOpenBrowserWindow,
  ViewportBox,
} from '../types.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'

export function computeAspectFitViewportRect(
  stageWidth: number,
  stageHeight: number,
  contentWidth: number,
  contentHeight: number,
): OverlayViewportRect {
  if (stageWidth <= 0 || stageHeight <= 0 || contentWidth <= 0 || contentHeight <= 0) {
    return { offsetX: 0, offsetY: 0, renderWidth: Math.max(0, stageWidth), renderHeight: Math.max(0, stageHeight) }
  }
  const scale = Math.min(stageWidth / contentWidth, stageHeight / contentHeight)
  const renderWidth = contentWidth * scale
  const renderHeight = contentHeight * scale
  return {
    offsetX: (stageWidth - renderWidth) / 2,
    offsetY: (stageHeight - renderHeight) / 2,
    renderWidth,
    renderHeight,
  }
}

export type HighlightTagPlacementKind = 'above' | 'below' | 'inside'

export interface HighlightTagPlacementInput {
  readonly boxLeft: number
  readonly boxTop: number
  readonly boxWidth: number
  readonly boxHeight: number
  readonly stageWidth: number
  readonly stageHeight: number
  readonly tagWidth?: number | undefined
  readonly tagHeight?: number | undefined
  readonly margin?: number | undefined
  readonly gap?: number | undefined
  readonly maxTagWidth?: number | undefined
}

export interface HighlightTagPlacement {
  readonly left: number
  readonly top: number
  readonly maxWidth: number
  readonly placement: HighlightTagPlacementKind
}

export interface DomHighlightRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly stageWidth: number
  readonly stageHeight: number
}

export function estimateHighlightTagWidth(label: string, maxWidth: number): number {
  if (maxWidth <= 0) return 0
  return Math.min(maxWidth, Math.max(64, Math.ceil(label.length * 6.8 + 16)))
}

export function computeHighlightTagPlacement(input: HighlightTagPlacementInput): HighlightTagPlacement {
  const margin = input.margin ?? 6
  const gap = input.gap ?? 6
  const tagHeight = Math.max(1, input.tagHeight ?? 22)
  const capWidth = input.maxTagWidth ?? 280
  const stageWidth = Math.max(0, input.stageWidth)
  const stageHeight = Math.max(0, input.stageHeight)
  const availableWidth = Math.max(0, stageWidth - margin * 2)
  const maxWidth = stageWidth > 0 ? Math.min(capWidth, availableWidth) : capWidth
  const effectiveTagWidth = Math.min(maxWidth, Math.max(0, input.tagWidth ?? maxWidth))

  const boxBottom = input.boxTop + input.boxHeight
  const maxTop = Math.max(margin, stageHeight - tagHeight - margin)
  const aboveTop = input.boxTop - tagHeight - gap
  const belowTop = boxBottom + gap

  let placement: HighlightTagPlacementKind
  let top: number
  if (aboveTop >= margin && aboveTop <= maxTop) {
    placement = 'above'
    top = aboveTop
  } else if (belowTop >= margin && belowTop + tagHeight <= stageHeight - margin) {
    placement = 'below'
    top = belowTop
  } else {
    placement = 'inside'
    top = Math.max(margin, Math.min(maxTop, input.boxTop + gap))
  }

  const maxLeft = Math.max(margin, stageWidth - effectiveTagWidth - margin)
  const left = Math.max(margin, Math.min(maxLeft, input.boxLeft))

  return { left: Math.round(left), top: Math.round(top), maxWidth: Math.round(maxWidth), placement }
}

export function clampAnchor(box: ViewportBox, stageWidth: number, stageHeight: number): { left: number; top: number } {
  const margin = 10
  const popoverWidth = 316
  const popoverHeight = 220
  const effectiveWidth = stageWidth > 0 ? Math.min(popoverWidth, Math.max(0, stageWidth - margin * 2)) : popoverWidth
  const effectiveHeight = stageHeight > 0
    ? Math.min(popoverHeight, Math.max(0, stageHeight - margin * 2))
    : popoverHeight
  const maxLeft = Math.max(margin, stageWidth - effectiveWidth - margin)
  const maxTop = Math.max(margin, stageHeight - effectiveHeight - margin)
  const rightCandidate = box.x + box.width + margin
  const leftCandidate = box.x - effectiveWidth - margin
  const left = rightCandidate + effectiveWidth <= stageWidth - margin
    ? Math.max(margin, rightCandidate)
    : leftCandidate >= margin
    ? Math.min(maxLeft, leftCandidate)
    : Math.max(margin, Math.min(maxLeft, box.x))
  const top = Math.max(margin, Math.min(maxTop, box.y))
  return { left: Math.round(left), top: Math.round(top) }
}

/**
 * Crop a padded region directly from the live painted screencast canvas.
 * Avoids calling CDP `Page.captureScreenshot({ clip })`, which can warp
 * active `Page.startScreencast` frames in headless Chrome.
 */
export function cropRegionFromCanvas(
  source: HTMLCanvasElement | HTMLVideoElement | null,
  box: ViewportBox,
  viewportSize?: { readonly width: number; readonly height: number },
): string | undefined {
  if (!source) return undefined
  const srcWidth = 'videoWidth' in source ? source.videoWidth : source.width
  const srcHeight = 'videoHeight' in source ? source.videoHeight : source.height
  if (srcWidth <= 0 || srcHeight <= 0) return undefined
  if (box.width <= 0 || box.height <= 0) return undefined
  const scaleX = viewportSize && viewportSize.width > 0 ? srcWidth / viewportSize.width : 1
  const scaleY = viewportSize && viewportSize.height > 0 ? srcHeight / viewportSize.height : 1
  const pad = 8
  const sx = Math.max(0, Math.floor((box.x - pad) * scaleX))
  const sy = Math.max(0, Math.floor((box.y - pad) * scaleY))
  const sw = Math.max(1, Math.min(srcWidth - sx, Math.ceil((box.width + pad * 2) * scaleX)))
  const sh = Math.max(1, Math.min(srcHeight - sy, Math.ceil((box.height + pad * 2) * scaleY)))
  if (sw <= 0 || sh <= 0) return undefined
  try {
    const offscreen = document.createElement('canvas')
    offscreen.width = sw
    offscreen.height = sh
    const ctx2d = offscreen.getContext('2d')
    if (!ctx2d) return undefined
    ctx2d.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh)
    const dataUrl = offscreen.toDataURL('image/png')
    if (dataUrl && dataUrl.startsWith('data:image/')) {
      return dataUrl
    }
  } catch {
    // Tainted or unsupported canvas export -> fall back to server capture.
  }
  return undefined
}

export function filterProfilesForNode(
  profiles: readonly PublicBrowserProfile[],
  node: BrowserMeshNodeSummary | undefined,
  localNodeId: string | undefined,
): readonly PublicBrowserProfile[] {
  if (!node) return profiles
  return profiles.filter(profile => {
    if (!profile.targetNodeId || profile.targetNodeId === 'self') return node.isSelf
    if (profile.targetNodeId === node.nodeId) return true
    if (node.isSelf && localNodeId && profile.targetNodeId === localNodeId) return true
    return false
  })
}

export function deriveBrowserTabTitle(
  pageTitle: string | undefined,
  url: string | undefined,
  zh: boolean,
): string {
  const trimmedTitle = pageTitle?.trim()
  if (trimmedTitle && trimmedTitle.toLowerCase() !== 'about:blank') {
    return trimmedTitle
  }
  const trimmedUrl = url?.trim()
  if (trimmedUrl) {
    if (trimmedUrl.toLowerCase() === 'about:blank') {
      return zh ? '新标签页' : 'New Tab'
    }
    try {
      const parsed = new URL(trimmedUrl)
      if (parsed.hostname) return parsed.hostname
    } catch {
      return trimmedUrl
    }
  }
  return zh ? '浏览器' : 'Browser'
}

export type KnownBrowserBrandId = 'chrome' | 'chromium' | 'safari' | 'firefox' | 'edge' | 'brave' | 'arc'

export function detectKnownBrowserBrand(
  browserVersion: string | undefined,
  profileName: string | undefined,
): { readonly icon: KnownBrowserBrandId; readonly label: string } | undefined {
  const probe = `${browserVersion ?? ''} ${profileName ?? ''}`.toLowerCase()
  if (probe.includes('firefox') || probe.includes('gecko/')) return { icon: 'firefox', label: 'Firefox' }
  if (probe.includes('edg/') || probe.includes('edge')) return { icon: 'edge', label: 'Microsoft Edge' }
  if (probe.includes('brave')) return { icon: 'brave', label: 'Brave' }
  if (probe.includes('arc')) return { icon: 'arc', label: 'Arc' }
  if (probe.includes('chromium')) return { icon: 'chromium', label: 'Chromium' }
  if (probe.includes('safari') && !probe.includes('chrome')) return { icon: 'safari', label: 'Safari' }
  if (probe.includes('chrome')) return { icon: 'chrome', label: 'Chrome' }
  return undefined
}

export function detectBrowserBrand(
  browserVersion: string | undefined,
  profileName: string | undefined,
): { readonly icon: KnownBrowserBrandId; readonly label: string } {
  return detectKnownBrowserBrand(browserVersion, profileName) ?? { icon: 'chrome', label: 'Chrome' }
}

function detectDeviceIcon(node: BrowserMeshNodeSummary | undefined): string {
  if (!node || node.isSelf) {
    const name = node?.displayName?.toLowerCase() ?? ''
    if (name.includes('server') || name.includes('linux')) return 'server'
    return 'laptop'
  }
  const name = node.displayName.toLowerCase()
  if (name.includes('macbook') || name.includes('laptop')) return 'laptop'
  if (name.includes('imac') || name.includes('studio') || name.includes('desktop')) return 'desktop'
  return 'server'
}

export function deriveInitials(label: string): string {
  const trimmed = label.trim()
  if (!trimmed) return 'U'
  const words = trimmed.split(/[\s._-]+/u).filter(Boolean)
  if (words.length >= 2) {
    return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase()
  }
  return trimmed.slice(0, 2).toUpperCase()
}

export const ANONYMOUS_ACCOUNT_RE = /^(?:incognito|anonymous|guest|无痕|匿名|访客)$/iu

/**
 * Build the 3-to-4 layer composite tab icon stack (top-to-bottom z-index):
 * `[favicon, account?, browser, device]`.
 * Strictly omits the `account` layer for incognito/anonymous profiles or when no account identity exists.
 */
export function buildBrowserIconStack(input: {
  readonly pageTitle?: string | undefined
  readonly url?: string | undefined
  readonly faviconDataUrl?: string | undefined
  readonly profile?: PublicBrowserProfile | undefined
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly node?: BrowserMeshNodeSummary | undefined
  readonly zh: boolean
}): readonly ConversationPaneIconLayer[] {
  const { pageTitle, url, faviconDataUrl, profile, session, node, zh } = input
  const siteLabel = deriveBrowserTabTitle(pageTitle, url, zh)
  const layers: ConversationPaneIconLayer[] = [
    {
      id: 'favicon',
      kind: 'favicon',
      label: siteLabel,
      ...(faviconDataUrl ? { imageUrl: faviconDataUrl } : {}),
      icon: 'globe',
    },
  ]

  const isIncognito = Boolean(
    profile?.incognito
      || profile?.launchConfig?.extraArgs?.some(arg => arg === '--incognito' || arg === '--guest'),
  )
  const rawAccountLabel = profile?.accountLabel?.trim()
    || profile?.launchConfig?.profileDirectory?.trim()
    || profile?.launchConfig?.runAsUser?.trim()
    || session?.accountLabel?.trim()
  const resolvedAvatarUrl = profile?.accountAvatarUrl ?? session?.accountAvatarUrl
  const hasExplicitAccount = !isIncognito
    && Boolean(
      resolvedAvatarUrl
        || (rawAccountLabel && !ANONYMOUS_ACCOUNT_RE.test(rawAccountLabel)),
    )
  if (hasExplicitAccount) {
    const accountLabel = rawAccountLabel || (zh ? '已登录账号' : 'Signed-in account')
    layers.push({
      id: 'account',
      kind: 'account',
      label: accountLabel,
      ...(resolvedAvatarUrl ? { imageUrl: resolvedAvatarUrl } : {}),
      initials: deriveInitials(accountLabel),
      icon: 'user',
    })
  }

  const brand = detectBrowserBrand(session?.browserVersion, profile?.name ?? session?.profileName)
  layers.push({
    id: 'browser',
    kind: 'browser',
    label: brand.label,
    icon: brand.icon,
  })

  const deviceLabel = node?.displayName?.trim()
    ? (node.isSelf ? `${zh ? '本机' : 'Local'} · ${node.displayName}` : node.displayName)
    : (zh ? '本机' : 'Local')
  layers.push({
    id: 'device',
    kind: 'device',
    label: deviceLabel,
    icon: detectDeviceIcon(node),
  })

  return layers
}

export function buildBoundPaneUpdate(
  currentParams: Readonly<Record<string, unknown>>,
  boundSession: PublicBrowserSessionSummary,
  boundTarget: {
    readonly targetId?: string | undefined
    readonly title?: string | undefined
    readonly url?: string | undefined
  } | undefined,
  zh: boolean,
  extra?: {
    readonly viewportMode?: BrowserViewportMode | undefined
    readonly iconStack?: readonly ConversationPaneIconLayer[] | undefined
  },
): {
  readonly syncKey: string
  readonly title: string
  readonly targetNodeId?: string | undefined
  readonly iconStack?: readonly ConversationPaneIconLayer[] | undefined
  readonly params: Record<string, unknown>
} {
  const resolvedTargetId = boundTarget?.targetId ?? boundSession.activeTargetId
  const resolvedUrl = boundTarget?.url ?? boundSession.activeUrl
  const resolvedTitle = boundTarget?.title ?? boundSession.activeTitle
  const title = deriveBrowserTabTitle(resolvedTitle, resolvedUrl, zh)
  const resolvedViewportMode: BrowserViewportMode = extra?.viewportMode
    ?? (currentParams.viewportMode === 'native' ? 'native' : boundSession.viewportMode ?? 'fit-pane')
  const params: Record<string, unknown> = {
    ...currentParams,
    sessionId: boundSession.sessionId,
    profileId: boundSession.profileId,
    viewportMode: resolvedViewportMode,
    supportsDetachHide: Boolean(boundSession.sessionId && resolvedTargetId),
    ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
  }
  delete params.createNewTarget
  delete params.discoveredEndpointId
  delete params.explicitConnect
  const syncKey = JSON.stringify({
    title,
    targetNodeId: boundSession.targetNodeId,
    sessionId: boundSession.sessionId,
    profileId: boundSession.profileId,
    targetId: resolvedTargetId,
    url: resolvedUrl,
    viewportMode: resolvedViewportMode,
    iconStack: extra?.iconStack,
  })
  return { syncKey, title, targetNodeId: boundSession.targetNodeId, iconStack: extra?.iconStack, params }
}

export async function attachPersistedBrowserSession(
  api: BrowserCdpApiClient,
  input: {
    readonly sessionId?: string | undefined
    readonly discoveredEndpointId?: string | undefined
    readonly explicitConnect?: boolean | undefined
    readonly targetId?: string | undefined
    readonly url?: string | undefined
    readonly createNewTarget?: boolean | undefined
  },
): Promise<
  {
    readonly session: PublicBrowserSessionSummary
    readonly targets: readonly CdpTargetInfo[]
    readonly activeTarget?: CdpTargetInfo | undefined
  } | undefined
> {
  if (!input.sessionId && input.discoveredEndpointId) {
    if (!input.explicitConnect) return undefined
    const created = await api.startSession({
      discoveredEndpointId: input.discoveredEndpointId,
      forceRetry: true,
    })
    const list = input.targetId
      ? await api.activateTarget(created.sessionId, input.targetId).catch(() => api.listTargets(created.sessionId))
      : await api.listTargets(created.sessionId).catch(() => [])
    const activeTarget = (input.targetId ? list.find(t => t.targetId === input.targetId) : undefined)
      ?? list.find(t => t.active)
      ?? list[0]
    return {
      session: {
        ...created,
        activeTargetId: activeTarget?.targetId ?? input.targetId ?? created.activeTargetId,
        activeUrl: activeTarget?.url ?? input.url ?? created.activeUrl,
        activeTitle: activeTarget?.title ?? created.activeTitle,
      },
      targets: list,
      activeTarget,
    }
  }
  if (!input.sessionId) return undefined

  const existingSessions = await api.listSessions()
  const matched = existingSessions.find(item => item.sessionId === input.sessionId)
  if (!matched) return undefined

  if (input.createNewTarget) {
    const nextTargets = await api.createTarget(matched.sessionId, input.url || 'about:blank')
    const createdTarget = nextTargets.find(t => t.active) ?? nextTargets[nextTargets.length - 1]
    return {
      session: {
        ...matched,
        activeTargetId: createdTarget?.targetId ?? matched.activeTargetId,
        activeUrl: createdTarget?.url ?? input.url ?? matched.activeUrl,
        activeTitle: createdTarget?.title ?? matched.activeTitle,
      },
      targets: nextTargets,
      activeTarget: createdTarget,
    }
  }

  const list = await api.listTargets(matched.sessionId).catch(() => [])
  const matchedTarget = (input.targetId ? list.find(t => t.targetId === input.targetId) : undefined)
    ?? list.find(t => t.targetId === matched.activeTargetId)
    ?? list.find(t => t.active)
    ?? list[0]
  return {
    session: {
      ...matched,
      activeTargetId: matchedTarget?.targetId ?? input.targetId ?? matched.activeTargetId,
      activeUrl: matchedTarget?.url ?? input.url ?? matched.activeUrl,
      activeTitle: matchedTarget?.title ?? matched.activeTitle,
    },
    targets: list,
    activeTarget: matchedTarget,
  }
}

export function dispatchOpenBrowserTabCommand(
  session: PublicBrowserSessionSummary,
  fallbackNodeId: string | undefined,
  zh: boolean,
): boolean {
  const bus = globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  if (!bus || typeof bus.dispatch !== 'function') return false
  const commandId = `browser-tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  bus.dispatch({
    commandId,
    action: 'open',
    type: 'browser-cdp',
    title: zh ? '新标签页' : 'New Tab',
    targetNodeId: session.targetNodeId ?? fallbackNodeId,
    params: {
      profileId: session.profileId,
      sessionId: session.sessionId,
      createNewTarget: true,
    },
  })
  return true
}

export function dispatchOpenBlankBrowserTabCommand(
  zh: boolean,
  options?: { readonly targetNodeId?: string | undefined; readonly profileId?: string | undefined },
): boolean {
  const bus = globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  if (!bus || typeof bus.dispatch !== 'function') return false
  const commandId = `browser-newtab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  bus.dispatch({
    commandId,
    action: 'open',
    type: 'browser-cdp',
    title: zh ? '新标签页' : 'New Tab',
    ...(options?.targetNodeId ? { targetNodeId: options.targetNodeId } : {}),
    params: {
      ...(options?.profileId ? { profileId: options.profileId } : {}),
    },
  })
  return true
}

export function dispatchOpenBrowserManagePagesTabCommand(
  zh: boolean,
  scope?: {
    readonly sessionId?: string | undefined
    readonly profileId?: string | undefined
    readonly targetNodeId?: string | undefined
  },
): boolean {
  const bus = globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  if (!bus || typeof bus.dispatch !== 'function') return false
  const commandId = `browser-manage-pages-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  bus.dispatch({
    commandId,
    action: 'open',
    type: 'browser-cdp',
    title: zh ? '页面管理' : 'Pages',
    ...(scope?.targetNodeId ? { targetNodeId: scope.targetNodeId } : {}),
    params: {
      view: 'manage-pages',
      supportsDetachHide: false,
      ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
      ...(scope?.profileId ? { profileId: scope.profileId } : {}),
    },
    dedupeKey: 'browser-cdp:manage-pages',
    reuseExisting: true,
  })
  return true
}

export function dispatchOpenBrowserManageAccountsTabCommand(zh: boolean): boolean {
  const bus = globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  if (!bus || typeof bus.dispatch !== 'function') return false
  const commandId = `browser-manage-accounts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  bus.dispatch({
    commandId,
    action: 'open',
    type: 'browser-cdp',
    title: zh ? '账号管理' : 'Accounts',
    params: { view: 'manage-accounts', supportsDetachHide: false },
    dedupeKey: 'browser-cdp:manage-accounts',
    reuseExisting: true,
  })
  return true
}

export function dispatchOpenBrowserManageDevicesTabCommand(zh: boolean): boolean {
  const bus = globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  if (!bus || typeof bus.dispatch !== 'function') return false
  const commandId = `browser-manage-devices-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  bus.dispatch({
    commandId,
    action: 'open',
    type: 'browser-cdp',
    title: zh ? '设备管理' : 'Devices',
    params: { view: 'manage-devices', supportsDetachHide: false },
    dedupeKey: 'browser-cdp:manage-devices',
    reuseExisting: true,
  })
  return true
}

/** @deprecated Prefer `dispatchOpenBrowserManageAccountsTabCommand`. */
export function dispatchOpenBrowserManageTabCommand(zh: boolean): boolean {
  return dispatchOpenBrowserManageAccountsTabCommand(zh)
}

export function dispatchOpenBrowserHistoryTabCommand(zh: boolean): boolean {
  const bus = globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  if (!bus || typeof bus.dispatch !== 'function') return false
  const commandId = `browser-history-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  bus.dispatch({
    commandId,
    action: 'open',
    type: 'browser-cdp',
    title: zh ? '历史记录' : 'History',
    params: { view: 'history', supportsDetachHide: false },
    dedupeKey: 'browser-cdp:history',
    reuseExisting: true,
  })
  return true
}

export function mapStagePointerToViewport(
  stage: HTMLDivElement | null,
  clientX: number,
  clientY: number,
  frameWidth: number,
  frameHeight: number,
  cachedRect?: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'> | null,
): {
  readonly x: number
  readonly y: number
  readonly localX: number
  readonly localY: number
  readonly inViewport: boolean
} {
  if (!stage) return { x: 0, y: 0, localX: 0, localY: 0, inViewport: false }
  const rect = cachedRect && cachedRect.width > 0 && cachedRect.height > 0
    ? cachedRect
    : stage.getBoundingClientRect()
  const rawLocalX = clientX - rect.left
  const rawLocalY = clientY - rect.top
  const localX = Math.max(0, Math.min(rect.width, rawLocalX))
  const localY = Math.max(0, Math.min(rect.height, rawLocalY))
  const painted = computeAspectFitViewportRect(rect.width, rect.height, frameWidth, frameHeight)
  const inViewport = painted.renderWidth > 0
    && painted.renderHeight > 0
    && rawLocalX >= painted.offsetX
    && rawLocalX <= painted.offsetX + painted.renderWidth
    && rawLocalY >= painted.offsetY
    && rawLocalY <= painted.offsetY + painted.renderHeight
  const contentX = Math.max(0, Math.min(painted.renderWidth, rawLocalX - painted.offsetX))
  const contentY = Math.max(0, Math.min(painted.renderHeight, rawLocalY - painted.offsetY))
  const scaleX = painted.renderWidth > 0 ? frameWidth / painted.renderWidth : 1
  const scaleY = painted.renderHeight > 0 ? frameHeight / painted.renderHeight : 1
  return {
    x: Math.round(contentX * scaleX),
    y: Math.round(contentY * scaleY),
    localX: Math.round(localX),
    localY: Math.round(localY),
    inViewport,
  }
}

export function computeDomHighlightRect(
  stage: HTMLDivElement | null,
  box: ViewportBox,
  frameWidth: number,
  frameHeight: number,
): DomHighlightRect {
  const stageWidth = stage?.clientWidth || frameWidth
  const stageHeight = stage?.clientHeight || frameHeight
  const painted = computeAspectFitViewportRect(stageWidth, stageHeight, frameWidth, frameHeight)
  const sx = frameWidth > 0 ? painted.renderWidth / frameWidth : 1
  const sy = frameHeight > 0 ? painted.renderHeight / frameHeight : 1
  return {
    left: Math.round(painted.offsetX + box.x * sx),
    top: Math.round(painted.offsetY + box.y * sy),
    width: Math.max(8, Math.round(box.width * sx)),
    height: Math.max(8, Math.round(box.height * sy)),
    stageWidth,
    stageHeight,
  }
}

export function computeDomHighlightStyle(
  stage: HTMLDivElement | null,
  box: ViewportBox,
  frameWidth: number,
  frameHeight: number,
): { readonly left: string; readonly top: string; readonly width: string; readonly height: string } {
  const rect = computeDomHighlightRect(stage, box, frameWidth, frameHeight)
  return {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  }
}

export function computeDragSelectionStyle(
  selection: { readonly startX: number; readonly startY: number; readonly currentX: number; readonly currentY: number },
): { readonly left: string; readonly top: string; readonly width: string; readonly height: string } | undefined {
  const left = Math.min(selection.startX, selection.currentX)
  const top = Math.min(selection.startY, selection.currentY)
  const width = Math.abs(selection.currentX - selection.startX)
  const height = Math.abs(selection.currentY - selection.startY)
  if (width < 4 && height < 4) return undefined
  return { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` }
}

export function computeDragCommentTarget(
  dragStart: { readonly startX: number; readonly startY: number },
  localEnd: { readonly localX: number; readonly localY: number },
  stageSize: { readonly width: number; readonly height: number },
  frameSize: { readonly width: number; readonly height: number },
): { readonly box: ViewportBox; readonly anchor: { readonly left: number; readonly top: number } } | undefined {
  const dx = Math.abs(localEnd.localX - dragStart.startX)
  const dy = Math.abs(localEnd.localY - dragStart.startY)
  if (dx < 12 || dy < 12) return undefined
  const painted = computeAspectFitViewportRect(stageSize.width, stageSize.height, frameSize.width, frameSize.height)
  const scaleX = painted.renderWidth > 0 ? frameSize.width / painted.renderWidth : 1
  const scaleY = painted.renderHeight > 0 ? frameSize.height / painted.renderHeight : 1
  const localBox: ViewportBox = {
    x: Math.min(dragStart.startX, localEnd.localX),
    y: Math.min(dragStart.startY, localEnd.localY),
    width: dx,
    height: dy,
  }
  const contentX = Math.max(0, localBox.x - painted.offsetX)
  const contentY = Math.max(0, localBox.y - painted.offsetY)
  return {
    box: {
      x: Math.round(contentX * scaleX),
      y: Math.round(contentY * scaleY),
      width: Math.round(localBox.width * scaleX),
      height: Math.round(localBox.height * scaleY),
    },
    anchor: clampAnchor(localBox, stageSize.width, stageSize.height),
  }
}

export const AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY = 'cordisx:browser-cdp:auto-connect-default:v1'

const autoConnectListeners = new Set<() => void>()

export function loadAutoConnectDefaultBrowser(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true
    const raw = window.localStorage.getItem(AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY)
    if (raw === null) return true
    return raw !== 'false'
  } catch {
    return true
  }
}

export function saveAutoConnectDefaultBrowser(enabled: boolean): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY, enabled ? 'true' : 'false')
    }
  } catch {
    // Ignore storage errors
  }
  for (const listener of autoConnectListeners) {
    listener()
  }
}

export function subscribeAutoConnectDefaultBrowser(listener: () => void): () => void {
  autoConnectListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY) listener()
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
  }
  return () => {
    autoConnectListeners.delete(listener)
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage)
    }
  }
}

export {
  isLocalOrPrivateHostname,
  type NavigableUrlErrorReason,
  type NavigableUrlParseResult,
  normalizeNavigableUrl,
  parseNavigableUrl,
  urlsEffectivelyMatch,
} from '../url-utils.js'

export async function attachOpenBrowserWindow(
  api: BrowserCdpApiClient,
  win: PublicOpenBrowserWindow,
): Promise<{
  readonly session: PublicBrowserSessionSummary
  readonly targets: readonly CdpTargetInfo[]
  readonly activeTarget?: CdpTargetInfo | undefined
}> {
  if (win.sessionId) {
    const sessions = await api.listSessions()
    const matched = sessions.find(item => item.sessionId === win.sessionId)
    if (matched) {
      const nextTargets = win.targetId
        ? await api.activateTarget(matched.sessionId, win.targetId).catch(() => api.listTargets(matched.sessionId))
        : await api.listTargets(matched.sessionId).catch(() => [])
      const activeTarget = (win.targetId ? nextTargets.find(t => t.targetId === win.targetId) : undefined)
        ?? nextTargets.find(t => t.active)
        ?? nextTargets[0]
      return {
        session: {
          ...matched,
          activeTargetId: activeTarget?.targetId ?? win.targetId ?? matched.activeTargetId,
          activeUrl: activeTarget?.url ?? win.url ?? matched.activeUrl,
          activeTitle: activeTarget?.title ?? win.title ?? matched.activeTitle,
        },
        targets: nextTargets,
        activeTarget,
      }
    }
  }

  const created = win.discoveredEndpointId
    ? await api.startSession({ discoveredEndpointId: win.discoveredEndpointId, forceRetry: true })
    : await api.startSession({ profileId: win.profileId, forceRetry: true })
  const nextTargets = win.targetId
    ? await api.activateTarget(created.sessionId, win.targetId).catch(() => api.listTargets(created.sessionId))
    : await api.listTargets(created.sessionId).catch(() => [])
  const activeTarget = (win.targetId ? nextTargets.find(t => t.targetId === win.targetId) : undefined)
    ?? nextTargets.find(t => t.active)
    ?? nextTargets[0]
  return {
    session: {
      ...created,
      activeTargetId: activeTarget?.targetId ?? win.targetId ?? created.activeTargetId,
      activeUrl: activeTarget?.url ?? win.url ?? created.activeUrl,
      activeTitle: activeTarget?.title ?? win.title ?? created.activeTitle,
    },
    targets: nextTargets,
    activeTarget,
  }
}

export function resolveInitialViewportMode(
  paneParams: Readonly<Record<string, unknown>>,
  initialSession?: PublicBrowserSessionSummary,
  initialProfiles?: readonly PublicBrowserProfile[],
): BrowserViewportMode {
  if (paneParams.viewportMode === 'native') return 'native'
  if (paneParams.viewportMode === 'fit-pane') return 'fit-pane'
  if (initialSession?.viewportMode) return initialSession.viewportMode
  const matchedProfile = initialProfiles?.find(p => p.id === initialSession?.profileId)
  return matchedProfile?.viewportMode ?? 'fit-pane'
}

export function sendViewportUpdateToApi(
  api: BrowserCdpApiClient,
  session: PublicBrowserSessionSummary,
  mode: BrowserViewportMode,
  stageEl: HTMLDivElement | null,
  fallbackSize: { readonly width: number; readonly height: number },
  sizeOverride?: { readonly width: number; readonly height: number },
  pageScaleFactor?: number,
): void {
  const scalePayload = typeof pageScaleFactor === 'number' && Number.isFinite(pageScaleFactor)
    ? { pageScaleFactor }
    : {}
  if (mode === 'native') {
    void api
      .setViewport(session.sessionId, { mode: 'native', targetId: session.activeTargetId, ...scalePayload })
      .catch(() => {})
    return
  }
  const rect = stageEl?.getBoundingClientRect()
  const rawW = sizeOverride?.width ?? (rect && rect.width >= 120 ? rect.width : fallbackSize.width)
  const rawH = sizeOverride?.height ?? (rect && rect.height >= 120 ? rect.height : fallbackSize.height)
  const width = Math.max(320, Math.min(3840, Math.round(rawW)))
  const height = Math.max(240, Math.min(2160, Math.round(rawH)))
  const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1
  void api
    .setViewport(session.sessionId, {
      mode: 'fit-pane',
      width,
      height,
      deviceScaleFactor: dpr,
      ...scalePayload,
      targetId: session.activeTargetId,
    })
    .catch(() => {})
}

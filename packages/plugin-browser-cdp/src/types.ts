import type { ReactNode } from 'react'

/** Connection strategy for a configured CDP browser profile. */
export type BrowserProfileMode = 'auto-discover' | 'manual-cdp' | 'managed-launch'

/** Viewport sizing behavior for a browser pane tab. */
export type BrowserViewportMode = 'fit-pane' | 'native'

/** Concrete resolved stream quality tier applied to CDP screencast & H.264 video encoding. */
export type ResolvedStreamQuality = 'smooth' | 'balanced' | 'sharp'

/** User-selectable stream quality mode (`auto` probes WS RTT/ACK/drops to pick a tier). */
export type StreamQualityMode = 'auto' | ResolvedStreamQuality

/** Config layer origin matching CordisX's 3-layer config model. */
export type BrowserConfigLayer = 'default' | 'platform' | 'user'

/** Mesh capability access level aligned with CordisX Mesh capabilities contract. */
export type BrowserMeshAccessLevel =
  | 'disabled'
  | 'view-only'
  | 'comment-inspect'
  | 'interact'
  | 'full-control'

/** Viewport dimensions in CSS pixels. */
export interface BrowserWindowSize {
  readonly width: number
  readonly height: number
}

/**
 * Managed Chrome/Chromium launch configuration.
 * Privileged fields (`runAsUser`, `executablePath`, privileged `extraArgs`)
 * require platform-admin permission (`browser.launch-privileged` / `host.browser.launch-privileged` / `host.settings.platform`).
 */
export interface BrowserLaunchConfig {
  readonly executablePath?: string | undefined
  readonly runAsUser?: string | undefined
  readonly userDataDir?: string | undefined
  readonly profileDirectory?: string | undefined
  readonly headless?: boolean | undefined
  readonly proxyServer?: string | undefined
  readonly noProxy?: string | undefined
  readonly windowSize?: BrowserWindowSize | undefined
  readonly extraArgs?: readonly string[] | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly startUrl?: string | undefined
}

/** Multi-instance browser profile definition stored across default/platform/user layers. */
export interface BrowserProfile {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly mode: BrowserProfileMode
  readonly enabled: boolean
  readonly targetNodeId?: string | undefined
  readonly cdpUrl?: string | undefined
  readonly autoDiscoverPaths?: readonly string[] | undefined
  readonly autoDiscoverPorts?: readonly number[] | undefined
  readonly launchConfig?: BrowserLaunchConfig | undefined
  readonly viewportMode?: BrowserViewportMode | undefined
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly incognito?: boolean | undefined
  readonly meshZoneIds?: readonly string[] | undefined
  readonly meshAccessLevel?: BrowserMeshAccessLevel | undefined
  readonly updatedAt?: string | undefined
}

/** Public projection of a browser profile safe for frontend display (never exposes raw ws tokens or secret env values). */
export interface PublicBrowserProfile {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly mode: BrowserProfileMode
  readonly enabled: boolean
  readonly targetNodeId?: string | undefined
  readonly hasCdpUrl: boolean
  readonly cdpHostLabel?: string | undefined
  readonly autoDiscoverPaths?: readonly string[] | undefined
  readonly autoDiscoverPorts?: readonly number[] | undefined
  readonly launchConfig?: PublicBrowserLaunchConfig | undefined
  readonly viewportMode: BrowserViewportMode
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly incognito?: boolean | undefined
  readonly meshZoneIds?: readonly string[] | undefined
  readonly meshAccessLevel: BrowserMeshAccessLevel
  readonly layer: BrowserConfigLayer
  readonly locked: boolean
  readonly overridden: boolean
  readonly updatedAt?: string | undefined
}

export interface PublicBrowserLaunchConfig {
  readonly executablePath?: string | undefined
  readonly runAsUser?: string | undefined
  readonly userDataDir?: string | undefined
  readonly profileDirectory?: string | undefined
  readonly headless: boolean
  readonly proxyServer?: string | undefined
  readonly noProxy?: string | undefined
  readonly windowSize?: BrowserWindowSize | undefined
  readonly extraArgs?: readonly string[] | undefined
  readonly envKeys?: readonly string[] | undefined
  readonly startUrl?: string | undefined
}

/** A discovered local Chrome/Edge/Brave/Arc/Chromium CDP endpoint (server-internal). */
export interface DiscoveredChromeEndpoint {
  readonly id: string
  readonly browserName: string
  readonly browserVersion?: string | undefined
  readonly source: 'devtools-active-port' | 'port-probe'
  readonly userDataDir?: string | undefined
  readonly host: string
  readonly port: number
  readonly wsPath: string
  readonly wsUrl: string
  readonly targetCount: number
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly discoveredAt: string
}

/** Mesh node summary displayed in the browser pane connection manager. */
export interface BrowserMeshNodeSummary {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health?: 'healthy' | 'degraded' | 'draining' | 'reconciling' | 'offline' | undefined
}

/** Public frontend projection of a discovered endpoint (never exposes raw wsUrl or port to frontend). */
export interface PublicDiscoveredChromeEndpoint {
  readonly id: string
  readonly browserName: string
  readonly browserVersion?: string | undefined
  readonly source: 'devtools-active-port' | 'port-probe'
  readonly label: string
  readonly targetCount: number
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly discoveredAt: string
}

/** Public frontend projection of an already-open browser page/window available for 1-click direct attach. */
export interface PublicOpenBrowserWindow {
  readonly id: string
  readonly nodeId: string
  readonly nodeLabel: string
  readonly isLocalNode: boolean
  readonly browserName: string
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly incognito?: boolean | undefined
  readonly sessionId?: string | undefined
  readonly discoveredEndpointId?: string | undefined
  readonly profileId?: string | undefined
  readonly targetId?: string | undefined
  readonly browserWindowId?: number | undefined
  readonly title: string
  readonly url: string
  readonly faviconDataUrl?: string | undefined
  readonly thumbnailDataUrl?: string | undefined
}

/** CordisX-internal browsing history entry persisted across reloads. */
export interface BrowserHistoryEntry {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly faviconDataUrl?: string | undefined
  readonly deviceLabel?: string | undefined
  readonly accountLabel?: string | undefined
  readonly visitedAt: string
}

/** A single browser tab/page target returned by CDP. */
export interface CdpTargetInfo {
  readonly targetId: string
  readonly type: string
  readonly title: string
  readonly url: string
  readonly attached?: boolean | undefined
  readonly active?: boolean | undefined
  readonly browserWindowId?: number | undefined
  readonly faviconDataUrl?: string | undefined
}

/** Bounding box in CSS viewport coordinates. */
export interface ViewportBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Remote focused input / caret bounding rect in CSS viewport coordinates. */
export interface BrowserFocusedInputRect {
  readonly editable: boolean
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly fontSize?: number | undefined
  readonly lineHeight?: number | undefined
}

/** Result of inspecting a DOM element at viewport coordinates `(x, y)` via CDP. */
export interface BrowserInspectResult {
  readonly tagName: string
  readonly id?: string | undefined
  readonly className?: string | undefined
  readonly selector: string
  readonly textSnippet: string
  readonly box: ViewportBox
  readonly keyStyles: Readonly<Record<string, string>>
  readonly sourceUrl?: string | undefined
  readonly pageTitle?: string | undefined
}

/** Result of capturing a full or clipped viewport screenshot via CDP. */
export interface BrowserScreenshotResult {
  readonly format: 'jpeg' | 'png' | 'webp'
  readonly dataUrl: string
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly clip?: ViewportBox | undefined
}

/** Screencast frame pushed over WebSocket to the frontend canvas. */
export interface ScreencastFramePayload {
  readonly sessionId: string
  readonly targetId: string
  readonly data: string
  readonly format: 'jpeg' | 'webp' | 'png'
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly pageScaleFactor: number
  readonly timestamp?: number | undefined
  readonly seq: number
}

/** Light interaction command forwarded to CDP. */
export type BrowserLightInteractAction =
  | {
    readonly kind: 'click'
    readonly x: number
    readonly y: number
    readonly button?: 'left' | 'right' | 'middle' | undefined
    readonly clickCount?: number | undefined
  }
  | {
    readonly kind: 'mouseDown'
    readonly x: number
    readonly y: number
    readonly button?: 'left' | 'right' | 'middle' | undefined
    readonly clickCount?: number | undefined
  }
  | {
    readonly kind: 'mouseUp'
    readonly x: number
    readonly y: number
    readonly button?: 'left' | 'right' | 'middle' | undefined
    readonly clickCount?: number | undefined
  }
  | {
    readonly kind: 'hover'
    readonly x: number
    readonly y: number
  }
  | {
    readonly kind: 'scroll'
    readonly x: number
    readonly y: number
    readonly deltaX: number
    readonly deltaY: number
  }
  | {
    readonly kind: 'pressKey'
    readonly key: string
    readonly code?: string | undefined
    readonly keyCode?: number | undefined
    readonly modifiers?: number | undefined
    readonly text?: string | undefined
  }
  | {
    readonly kind: 'insertText'
    readonly text: string
  }

/** Public summary of an active server-managed CDP session. */
export interface PublicBrowserSessionSummary {
  readonly sessionId: string
  readonly profileId?: string | undefined
  readonly profileName: string
  readonly mode: BrowserProfileMode
  readonly status: 'connecting' | 'connected' | 'closed' | 'error'
  readonly activeTargetId?: string | undefined
  readonly activeUrl?: string | undefined
  readonly activeTitle?: string | undefined
  readonly accountLabel?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly viewportMode?: BrowserViewportMode | undefined
  readonly targetNodeId?: string | undefined
  readonly meshDeviceId?: string | undefined
  readonly browserVersion?: string | undefined
  readonly managedPid?: number | undefined
  readonly webrtcAvailable?: boolean | undefined
  readonly webrtcUnavailableReason?: string | undefined
  readonly createdAt: string
  readonly error?: string | undefined
}

/**
 * Contract `cordisx.conversation-pane/v1` matching `@cordisx/plugin-conversations`.
 */
export const CONVERSATION_PANE_CONTRACT_V1 = 'cordisx.conversation-pane/v1'

export interface ConversationPaneIconLayer {
  readonly id: string
  readonly kind: 'favicon' | 'account' | 'browser' | 'device' | 'app' | 'custom'
  readonly label: string
  readonly imageUrl?: string | undefined
  readonly icon?: string | undefined
  readonly initials?: string | undefined
}

export interface ConversationPaneInstance {
  readonly paneId: string
  readonly type: string
  readonly title: string
  readonly targetNodeId?: string | undefined
  readonly iconStack?: readonly ConversationPaneIconLayer[] | undefined
  readonly params: Readonly<Record<string, unknown>>
  readonly scope: 'conversation' | 'global'
}

export interface ConversationPaneReviewComment {
  readonly paneType: string
  readonly paneTitle: string
  readonly sourceUrl?: string | undefined
  readonly targetNodeId?: string | undefined
  readonly targetLabel?: string | undefined
  readonly selector?: string | undefined
  readonly domSnippet?: string | undefined
  readonly computedStyles?: Readonly<Record<string, string>> | undefined
  readonly bounds?: ViewportBox | undefined
  readonly screenshotDataUrl?: string | undefined
  readonly comment: string
  readonly mode?: 'draft' | 'send' | undefined
}

export interface ConversationPanePendingReviewComment extends Omit<ConversationPaneReviewComment, 'mode'> {
  readonly id: string
  readonly createdAt: number
  readonly updatedAt?: number | undefined
  readonly paneId?: string | undefined
}

export interface ConversationPaneReviewCommentsController {
  readonly items: readonly ConversationPanePendingReviewComment[]
  readonly count: number
  readonly updateComment: (id: string, comment: string) => void
  readonly removeComment: (id: string) => void
  readonly clearAll: (filter?: { readonly paneType?: string | undefined }) => void
}

export interface ConversationPaneRenderContext {
  readonly pane: ConversationPaneInstance
  readonly activeConversationId: string | null
  readonly locale?: 'zh-CN' | 'en' | string | undefined
  readonly updatePane: (
    patch: Partial<Pick<ConversationPaneInstance, 'title' | 'targetNodeId' | 'iconStack' | 'params' | 'scope'>>,
  ) => void
  readonly closePane: () => void
  readonly submitReviewComment: (payload: ConversationPaneReviewComment) => Promise<void>
  readonly reviewComments?: ConversationPaneReviewCommentsController | undefined
}

export interface ConversationPaneLaunchTarget {
  readonly id: string
  readonly paneType: string
  readonly title: string
  readonly subtitle?: string | undefined
  readonly thumbnailDataUrl?: string | undefined
  readonly faviconUrl?: string | undefined
  readonly browserBrand?: string | undefined
  readonly accountAvatarUrl?: string | undefined
  readonly accountInitials?: string | undefined
  readonly paneTitle?: string | undefined
  readonly targetNodeId?: string | undefined
  readonly subgroupId?: string | undefined
  readonly subgroupTitle?: string | undefined
  readonly params: Readonly<Record<string, unknown>>
}

export interface ConversationPaneLaunchTargetGroup {
  readonly id: string
  readonly title: string
  readonly icon?: 'device-laptop' | 'device-desktop' | 'device-mobile' | string | undefined
  readonly order?: number | undefined
  readonly items: readonly ConversationPaneLaunchTarget[]
}

export interface ConversationPaneProvider {
  readonly type: string
  readonly title: string
  readonly description?: string | undefined
  readonly icon: string
  readonly group?: string | undefined
  readonly order?: number | undefined
  readonly keepAlive?: boolean | undefined
  readonly supportsRemoteNode?: boolean | undefined
  readonly supportsReviewComments?: boolean | undefined
  readonly supportsDetachHide?: boolean | undefined
  readonly canDetachHide?: ((pane: ConversationPaneInstance) => boolean) | undefined
  readonly defaultScope?: 'conversation' | 'global' | undefined
  readonly defaultParams?: Readonly<Record<string, unknown>> | undefined
  readonly render: (ctx: ConversationPaneRenderContext) => ReactNode
  readonly onClosePane?: ((pane: ConversationPaneInstance, mode: 'hide' | 'close') => void | Promise<void>) | undefined
  readonly listLaunchTargets?: (
    ctx: { readonly locale?: 'zh-CN' | 'en' | string | undefined },
  ) => Promise<readonly ConversationPaneLaunchTargetGroup[]>
}

export interface ConversationPaneRegistryV1 {
  register(provider: ConversationPaneProvider): () => void
  unregister?(type: string): void
}

export interface ConversationPaneCommandBusV1 {
  dispatch(command: {
    readonly commandId: string
    readonly action: 'open' | 'focus' | 'close' | 'update'
    readonly type?: string | undefined
    readonly title?: string | undefined
    readonly targetNodeId?: string | undefined
    readonly params?: Readonly<Record<string, unknown>> | undefined
    readonly dedupeKey?: string | undefined
    readonly reuseExisting?: boolean | undefined
  }): unknown
}

/**
 * Mesh node & abstract device endpoint health enum aligned 1:1 with `@cordisx/protocol/mesh/v1`.
 */
export type MeshEndpointHealth = 'healthy' | 'degraded' | 'draining' | 'reconciling' | 'offline'

/** Transport mechanism advertised by a Mesh capability descriptor. */
export type MeshCapabilityTransport = 'local' | 'mesh-tunnel'

export interface MeshCapabilityEndpointRef {
  readonly id: string
  readonly label: string
  readonly kind?: string | undefined
  readonly deviceClass?: 'physical' | 'abstract' | undefined
  readonly carrier?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface MeshCapabilityDescriptor {
  readonly id: string
  readonly kind: 'browser' | (string & {})
  readonly deviceClass?: 'abstract' | 'physical' | undefined
  readonly carrier?: 'cdp' | (string & {}) | undefined
  readonly label: string
  readonly description?: string | undefined
  readonly version: string
  readonly available: boolean
  readonly unavailableReason?: string | undefined
  readonly transport: MeshCapabilityTransport
  readonly actions: readonly string[]
  readonly actionLevels?: Readonly<Record<string, Exclude<BrowserMeshAccessLevel, 'disabled'>>> | undefined
  readonly endpoints?: readonly MeshCapabilityEndpointRef[] | undefined
  readonly defaultAccessLevel?: BrowserMeshAccessLevel | undefined
}

/**
 * Abstract Mesh device endpoint registration aligned with CordisX Mesh capabilities contract.
 */
export interface MeshDeviceEndpointRegistration {
  readonly id: string
  readonly displayName: string
  readonly kind: 'browser' | (string & {})
  readonly deviceClass: 'abstract' | 'physical'
  readonly carrier: 'cdp' | (string & {})
  readonly parentNodeId?: string | undefined
  readonly hostNodeId?: string | undefined
  readonly zoneIds?: readonly `zone:${string}`[] | undefined
  readonly capabilityId?: string | undefined
  readonly capabilityIds?: readonly string[] | undefined
  readonly defaultAccessLevel?: BrowserMeshAccessLevel | undefined
  readonly endpointUrl?: string | undefined
  readonly health?: MeshEndpointHealth | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface MeshCapabilityInvokeContext {
  readonly capabilityId: string
  readonly action: string
  readonly params: Readonly<Record<string, unknown>>
  readonly callerNodeId: string
  readonly targetNodeId: string
  readonly isRemoteCaller: boolean
  readonly zoneId?: `zone:${string}` | undefined
  readonly accessLevel: BrowserMeshAccessLevel
  readonly signal?: AbortSignal | undefined
}

export interface MeshCapabilityInvokeResult {
  readonly ok: boolean
  readonly data?: unknown
  readonly errorCode?: string | undefined
  readonly errorMessage?: string | undefined
  readonly durationMs?: number | undefined
}

export interface MeshCapabilityHandler {
  readonly id: string
  describe(): Promise<MeshCapabilityDescriptor> | MeshCapabilityDescriptor
  requiredAccessLevel?(
    action: string,
    params: Readonly<Record<string, unknown>>,
  ): Exclude<BrowserMeshAccessLevel, 'disabled'>
  invoke(context: MeshCapabilityInvokeContext): Promise<MeshCapabilityInvokeResult>
}

export interface MeshRegistryAdapter {
  readonly localNodeId?: string | undefined
  registerMeshDeviceEndpoint(endpoint: MeshDeviceEndpointRegistration): void | (() => void)
  unregisterMeshDeviceEndpoint(id: string): void | boolean
  registerMeshCapabilityHandler?(handler: MeshCapabilityHandler): void | (() => void)
  unregisterMeshCapabilityHandler?(capabilityId: string): void | boolean
  invokeRemoteNodeCapability?(input: {
    readonly nodeId: string
    readonly capabilityId: string
    readonly action: string
    readonly params: Readonly<Record<string, unknown>>
  }): Promise<unknown>
}

export interface BrowserCdpActivityHookPayload {
  readonly sessionId: string
  readonly accountId?: string | undefined
  readonly conversationId?: string | undefined
  readonly paneId: string
  readonly paneType: 'browser-cdp'
  readonly targetNodeId?: string | undefined
  readonly action: string
  readonly summary: string
  readonly url?: string | undefined
  readonly targetLabel?: string | undefined
  readonly selector?: string | undefined
  readonly bounds?: ViewportBox | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface BrowserCdpFrameHookPayload {
  readonly sessionId: string
  readonly accountId?: string | undefined
  readonly paneId: string
  readonly paneType: 'browser-cdp'
  readonly frame: ScreencastFramePayload
}

export interface BrowserCdpObservabilityHooks {
  readonly onActivity?: ((event: BrowserCdpActivityHookPayload) => void | Promise<void>) | undefined
  readonly onFrame?: ((input: BrowserCdpFrameHookPayload) => void | Promise<void>) | undefined
}

export type BrowserVisualEffectAction =
  | 'move'
  | 'click'
  | 'double-click'
  | 'right-click'
  | 'scroll'
  | 'drag'
  | 'swipe'
  | 'type'
  | 'key'
  | 'highlight'

export interface BrowserVisualEffectInput {
  readonly nodeId?: string | undefined
  readonly paneType: 'browser-cdp'
  readonly targetKey?: string | undefined
  readonly actor: 'ai' | 'user'
  readonly action: BrowserVisualEffectAction
  readonly x?: number | undefined
  readonly y?: number | undefined
  readonly viewportWidth?: number | undefined
  readonly viewportHeight?: number | undefined
  readonly deltaX?: number | undefined
  readonly deltaY?: number | undefined
  readonly box?: ViewportBox | undefined
  readonly label?: string | undefined
  readonly textLength?: number | undefined
}

export type BrowserVisualEffectEmitter = (input: BrowserVisualEffectInput) => unknown

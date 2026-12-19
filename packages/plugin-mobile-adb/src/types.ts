import type { ReactNode } from 'react'

/** Mesh capability access level aligned with CordisX Mesh capabilities contract. */
export type AdbCapabilityAccessLevel =
  | 'disabled'
  | 'view-only'
  | 'comment-inspect'
  | 'interact'
  | 'full-control'

const ACCESS_LEVEL_RANK: Readonly<Record<AdbCapabilityAccessLevel, number>> = Object.freeze({
  disabled: 0,
  'view-only': 1,
  'comment-inspect': 2,
  interact: 3,
  'full-control': 4,
})

/** True when a node's effective `mobile-adb` policy allows viewing devices & screenshots. */
export function canObserveMobileAdb(level: AdbCapabilityAccessLevel): boolean {
  return ACCESS_LEVEL_RANK[level] >= ACCESS_LEVEL_RANK['view-only']
}

/** True when a node's effective `mobile-adb` policy allows `dump-ui` hierarchy inspection. */
export function canInspectMobileAdb(level: AdbCapabilityAccessLevel): boolean {
  return ACCESS_LEVEL_RANK[level] >= ACCESS_LEVEL_RANK['comment-inspect']
}

/** True when a node's effective `mobile-adb` policy allows tap/swipe/input/keyevent (`interact`+). */
export function canInteractMobileAdb(level: AdbCapabilityAccessLevel): boolean {
  return ACCESS_LEVEL_RANK[level] >= ACCESS_LEVEL_RANK.interact
}

/** True when a node's effective `mobile-adb` policy allows `connect-wireless`/`launch-app`/`open-url`. */
export function canFullControlMobileAdb(level: AdbCapabilityAccessLevel): boolean {
  return ACCESS_LEVEL_RANK[level] >= ACCESS_LEVEL_RANK['full-control']
}

/** Normalize an unknown access-level string to a valid fail-closed level. */
export function normalizeAdbAccessLevel(raw: unknown): AdbCapabilityAccessLevel {
  if (
    raw === 'disabled'
    || raw === 'view-only'
    || raw === 'comment-inspect'
    || raw === 'interact'
    || raw === 'full-control'
  ) {
    return raw
  }
  return 'disabled'
}

/** Rectangular bounds in Android device pixel space. */
export interface AdbBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Summary of a local or remote Mesh node and its `mobile-adb` capability status. */
export interface AdbMeshNodeSummary {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health?: 'healthy' | 'degraded' | 'draining' | 'reconciling' | 'offline' | undefined
  readonly zoneId?: string | undefined
  readonly viaNodeId?: string | undefined
  readonly available: boolean
  readonly accessLevel: AdbCapabilityAccessLevel
  readonly version?: string | undefined
  readonly unavailableReason?: string | undefined
  readonly offline?: boolean | undefined
  readonly cached?: boolean | undefined
}

export type AdbDeviceState = 'device' | 'offline' | 'unauthorized' | 'recovery' | 'bootloader' | 'unknown'

/** Connected Android device discovered via `mobile-adb` `list-devices`. */
export interface AdbDeviceDescriptor {
  readonly serial: string
  readonly state: AdbDeviceState
  readonly carrier: 'usb' | 'adb'
  readonly isTcp: boolean
  readonly displayName: string
  readonly model?: string | undefined
  readonly device?: string | undefined
  readonly product?: string | undefined
  readonly transportId?: string | undefined
  readonly androidVersion?: string | undefined
  readonly sdkInt?: number | undefined
  readonly resolution?: string | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly batteryLevel?: number | undefined
  readonly batteryCharging?: boolean | undefined
}

/** Structured Android UI widget parsed from `uiautomator dump` XML. */
export interface AdbUiNode {
  readonly index: number
  readonly className: string
  readonly resourceId: string
  readonly text: string
  readonly contentDesc: string
  readonly packageName: string
  readonly clickable: boolean
  readonly enabled: boolean
  readonly focused: boolean
  readonly selected: boolean
  readonly scrollable: boolean
  readonly checkable: boolean
  readonly checked: boolean
  readonly bounds: AdbBounds
  readonly depth: number
}

/** Combined Android screen frame + `uiautomator` widget hierarchy snapshot. */
export interface AdbDeviceSnapshot {
  readonly serial: string
  readonly screenshotDataUrl?: string | undefined
  readonly screenWidth: number
  readonly screenHeight: number
  readonly nodes: readonly AdbUiNode[]
  readonly capturedAtMs: number
}

/** Allowed Android hardware/navigation keyevents (strict allowlist). */
export type AdbKeyeventName =
  | 'HOME'
  | 'BACK'
  | 'APP_SWITCH'
  | 'ENTER'
  | 'DEL'
  | 'WAKEUP'
  | 'VOLUME_UP'
  | 'VOLUME_DOWN'

/** Pane interaction mode in `MobileAdbPane`. */
export type MobileAdbPaneMode = 'review' | 'interact'

/** Persisted pane parameters stored inside `ConversationPaneInstance.params`. */
export interface MobileAdbPaneParams {
  readonly targetNodeId?: string | undefined
  readonly serial?: string | undefined
  readonly mode?: MobileAdbPaneMode | undefined
}

/** Visual operation overlay effect aligned with `@pane-action-visualizer` (`PaneVisualEffectEvent`). */
export interface MobileVisualActionEffect {
  readonly id: string
  readonly ts: number
  readonly nodeId?: string | undefined
  readonly paneType: 'mobile-adb'
  readonly targetKey?: string | undefined
  readonly actor: 'ai' | 'user'
  readonly action: 'click' | 'swipe' | 'type' | 'key' | 'highlight' | 'long-press'
  readonly x?: number | undefined
  readonly y?: number | undefined
  readonly endX?: number | undefined
  readonly endY?: number | undefined
  readonly viewportWidth?: number | undefined
  readonly viewportHeight?: number | undefined
  readonly box?: AdbBounds | undefined
  readonly label?: string | undefined
}

/** Best-effort UI action telemetry payload aligned with `POST /api/pane-observability/events`. */
export interface PaneActivityEventPayload {
  readonly conversationId?: string | null | undefined
  readonly paneId: string
  readonly paneType: string
  readonly targetNodeId?: string | undefined
  readonly action: string
  readonly summary: string
  readonly url?: string | undefined
  readonly targetLabel?: string | undefined
  readonly selector?: string | undefined
  readonly bounds?: AdbBounds | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

/**
 * Contract `cordisx.conversation-pane/v1` matching `@cordisx/plugin-conversations`,
 * `@cordisx/plugin-browser-cdp`, and `@cordisx/plugin-desktop-cua`.
 */
export const CONVERSATION_PANE_CONTRACT_V1 = 'cordisx.conversation-pane/v1'
export const MOBILE_ADB_PANE_TYPE = 'mobile-adb'
export const MOBILE_ADB_CAPABILITY_ID = 'mobile-adb'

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
  readonly bounds?: AdbBounds | undefined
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
  readonly navigatePath?: string | undefined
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

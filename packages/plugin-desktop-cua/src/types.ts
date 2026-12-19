import type { ReactNode } from 'react'

/** Mesh capability access level aligned with CordisX Mesh capabilities contract. */
export type CuaCapabilityAccessLevel =
  | 'disabled'
  | 'view-only'
  | 'comment-inspect'
  | 'interact'
  | 'full-control'

/** Ordered access-level rank for fail-closed gating checks. */
const ACCESS_LEVEL_RANK: Readonly<Record<CuaCapabilityAccessLevel, number>> = Object.freeze({
  disabled: 0,
  'view-only': 1,
  'comment-inspect': 2,
  interact: 3,
  'full-control': 4,
})

/** True when a node's effective `desktop-cua` policy allows viewing windows & screenshots. */
export function canObserveDesktopCua(level: CuaCapabilityAccessLevel): boolean {
  return ACCESS_LEVEL_RANK[level] >= ACCESS_LEVEL_RANK['view-only']
}

/** True when a node's effective `desktop-cua` policy allows review comments / inspection. */
export function canCommentDesktopCua(level: CuaCapabilityAccessLevel): boolean {
  return ACCESS_LEVEL_RANK[level] >= ACCESS_LEVEL_RANK['view-only']
}

/** True when a node's effective `desktop-cua` policy allows background light interactions (`interact`+). */
export function canInteractDesktopCua(level: CuaCapabilityAccessLevel): boolean {
  return ACCESS_LEVEL_RANK[level] >= ACCESS_LEVEL_RANK.interact
}

/** Normalize an unknown access-level string to a valid fail-closed level. */
export function normalizeCuaAccessLevel(raw: unknown): CuaCapabilityAccessLevel {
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

/** Rectangular bounds in pixel/point space. */
export interface CuaBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Summary of a local or remote Mesh node and its `desktop-cua` capability status. */
export interface CuaMeshNodeSummary {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health?: 'healthy' | 'degraded' | 'draining' | 'reconciling' | 'offline' | undefined
  readonly zoneId?: string | undefined
  readonly viaNodeId?: string | undefined
  readonly available: boolean
  readonly accessLevel: CuaCapabilityAccessLevel
  readonly version?: string | undefined
  readonly unavailableReason?: string | undefined
  readonly offline?: boolean | undefined
  readonly cached?: boolean | undefined
}

/** Running or installed desktop application returned by `list_apps`. */
export interface CuaAppInfo {
  readonly pid: number
  readonly name: string
  readonly bundleId?: string | undefined
  readonly launchPath?: string | undefined
  readonly running: boolean
  readonly active?: boolean | undefined
}

/** Physical or virtual desktop display returned by `list_displays`. */
export interface CuaDisplayInfo {
  readonly displayId: string
  readonly index: number
  readonly name: string
  readonly width: number
  readonly height: number
  readonly pixelWidth?: number | undefined
  readonly pixelHeight?: number | undefined
  readonly scaleFactor: number
  readonly isMain: boolean
  readonly isBuiltIn?: boolean | undefined
}

/** Desktop target kind in `DesktopCuaPane`. */
export type DesktopCuaTargetKind = 'window' | 'display'

/** Desktop window returned by `list_windows`. */
export interface CuaWindowInfo {
  readonly windowId: number
  readonly pid: number
  readonly appName: string
  readonly title: string
  readonly bounds?: CuaBounds | undefined
  readonly zIndex?: number | undefined
  readonly isOnScreen?: boolean | undefined
  readonly onCurrentSpace?: boolean | undefined
}

/** Parsed accessibility node from `get_window_state`, with both raw and screenshot-normalized bounds. */
export interface CuaAxNode {
  readonly elementIndex: number
  readonly role: string
  readonly title: string
  readonly value?: string | undefined
  readonly bounds: CuaBounds
  readonly normalizedBounds: CuaBounds
  readonly depth: number
  readonly parentIndex?: number | undefined
  readonly actions?: readonly string[] | undefined
}

/** Parsed window snapshot returned by `get_window_state` (and optional `screenshot` fallback). */
export interface CuaWindowSnapshot {
  readonly pid: number
  readonly windowId: number
  readonly screenshotDataUrl?: string | undefined
  readonly screenshotWidth: number
  readonly screenshotHeight: number
  readonly scaleFactor: number
  readonly windowBounds?: CuaBounds | undefined
  readonly nodes: readonly CuaAxNode[]
  readonly treeMarkdown?: string | undefined
  readonly degraded?: boolean | undefined
  readonly capturedAtMs: number
}

/** Scroll direction accepted by `cua-driver` `scroll`. */
export type CuaScrollDirection = 'up' | 'down' | 'left' | 'right'

/** Pane interaction mode in `DesktopCuaPane`. */
export type DesktopCuaPaneMode = 'review' | 'interact'

/** Persisted pane parameters stored inside `ConversationPaneInstance.params`. */
export interface DesktopCuaPaneParams {
  readonly targetNodeId?: string | undefined
  readonly targetKind?: DesktopCuaTargetKind | undefined
  readonly displayId?: string | undefined
  readonly displayIndex?: number | undefined
  readonly displayName?: string | undefined
  readonly appName?: string | undefined
  readonly windowTitle?: string | undefined
  readonly pid?: number | undefined
  readonly windowId?: number | undefined
  readonly mode?: DesktopCuaPaneMode | undefined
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
  readonly bounds?: CuaBounds | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

/**
 * Contract `cordisx.conversation-pane/v1` matching `@cordisx/plugin-conversations`
 * and `@cordisx/plugin-browser-cdp`.
 */
export const CONVERSATION_PANE_CONTRACT_V1 = 'cordisx.conversation-pane/v1'
export const DESKTOP_CUA_PANE_TYPE = 'desktop-cua'
export const DESKTOP_CUA_CAPABILITY_ID = 'desktop-cua'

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
  readonly bounds?: CuaBounds | undefined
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

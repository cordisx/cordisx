import { createElement } from 'react'
import type {
  ConversationPaneCommandBusV1,
  ConversationPaneInstance,
  ConversationPaneLaunchTarget,
  ConversationPaneLaunchTargetGroup,
  ConversationPaneProvider,
  ConversationPaneRegistryV1,
  PublicOpenBrowserWindow,
} from '../types.js'
import { type BrowserCdpApiClient, createBrowserCdpApiClient } from './browser-cdp-api.js'
import {
  ANONYMOUS_ACCOUNT_RE,
  deriveBrowserTabTitle,
  deriveInitials,
  detectBrowserBrand,
} from './browser-cdp-pane-utils.js'
import { BrowserCdpPane } from './BrowserCdpPane.js'

declare global {
  var __CORDISX_CONVERSATION_PANE_REGISTRY_V1__: ConversationPaneRegistryV1 | undefined
  var __CORDISX_CONVERSATION_PANE_QUEUE_V1__: ConversationPaneProvider[] | undefined
  var __CORDISX_PANE_COMMAND_BUS_V1__: ConversationPaneCommandBusV1 | undefined
}

export const BROWSER_CDP_PANE_TYPE = 'browser-cdp'

function readNonEmptyParam(pane: ConversationPaneInstance, key: string): string | undefined {
  const value = pane.params?.[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function formatWindowSubtitle(url: string | undefined): string | undefined {
  const trimmed = url?.trim()
  if (!trimmed || trimmed.toLowerCase() === 'about:blank') return undefined
  try {
    const parsed = new URL(trimmed)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
    return `${parsed.host}${path}`
  } catch {
    return trimmed
  }
}

async function listBrowserLaunchTargets(
  client: BrowserCdpApiClient,
  locale: string | undefined,
): Promise<readonly ConversationPaneLaunchTargetGroup[]> {
  if (!client.listOpenWindows) return []
  const zh = (locale ?? 'zh-CN').toLowerCase().startsWith('zh')
  let windows: readonly PublicOpenBrowserWindow[]
  try {
    windows = await client.listOpenWindows()
  } catch {
    return []
  }
  if (windows.length === 0) return []

  // Lazily enrich active sessions that do not yet include a thumbnail (bounded to 12 items, fail-open).
  const thumbnails = new Map<string, string>()
  if (client.getThumbnail) {
    const candidates = windows.filter(win => !win.thumbnailDataUrl && Boolean(win.sessionId)).slice(0, 12)
    await Promise.all(
      candidates.map(async win => {
        try {
          const res = await client.getThumbnail!(win.sessionId!, win.targetId)
          if (res?.thumbnailDataUrl) thumbnails.set(win.id, res.thumbnailDataUrl)
        } catch {
          // Ignore thumbnail misses so launch target discovery stays fast and resilient.
        }
      }),
    )
  }

  const grouped = new Map<
    string,
    {
      readonly id: string
      readonly title: string
      readonly icon: string
      readonly order: number
      readonly windows: PublicOpenBrowserWindow[]
    }
  >()

  for (const win of windows) {
    const groupId = win.isLocalNode ? 'local' : win.nodeId
    let group = grouped.get(groupId)
    if (!group) {
      group = {
        id: groupId,
        title: win.nodeLabel?.trim() || (win.isLocalNode ? (zh ? '本机' : 'Local') : win.nodeId),
        icon: win.isLocalNode ? 'device-laptop' : 'device-desktop',
        order: win.isLocalNode ? 0 : 10,
        windows: [],
      }
      grouped.set(groupId, group)
    }
    group.windows.push(win)
  }

  return [...grouped.values()]
    .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title))
    .map(group => {
      const windowOrdinals = new Map<number, number>()
      for (const win of group.windows) {
        if (typeof win.browserWindowId === 'number' && !windowOrdinals.has(win.browserWindowId)) {
          windowOrdinals.set(win.browserWindowId, windowOrdinals.size + 1)
        }
      }
      const hasMultipleWindows = windowOrdinals.size >= 2

      const items: ConversationPaneLaunchTarget[] = group.windows.map(win => {
        const title = deriveBrowserTabTitle(win.title, win.url, zh)
        const subtitle = formatWindowSubtitle(win.url)
        const brand = detectBrowserBrand(win.browserName, undefined).icon
        const rawAccount = win.accountLabel?.trim()
        const isAnonymous = Boolean(win.incognito) || (Boolean(rawAccount) && ANONYMOUS_ACCOUNT_RE.test(rawAccount!))
        const accountAvatarUrl = !isAnonymous ? win.accountAvatarUrl : undefined
        const accountInitials = !isAnonymous && !accountAvatarUrl && rawAccount ? deriveInitials(rawAccount) : undefined
        const thumbnailDataUrl = win.thumbnailDataUrl ?? thumbnails.get(win.id)
        const windowOrdinal = hasMultipleWindows && typeof win.browserWindowId === 'number'
          ? windowOrdinals.get(win.browserWindowId)
          : undefined

        return {
          id: `${BROWSER_CDP_PANE_TYPE}:${win.id}`,
          paneType: BROWSER_CDP_PANE_TYPE,
          title,
          ...(subtitle ? { subtitle } : {}),
          ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
          ...(win.faviconDataUrl ? { faviconUrl: win.faviconDataUrl } : {}),
          browserBrand: brand,
          ...(accountAvatarUrl ? { accountAvatarUrl } : {}),
          ...(accountInitials ? { accountInitials } : {}),
          paneTitle: title,
          targetNodeId: win.nodeId,
          ...(windowOrdinal !== undefined
            ? {
              subgroupId: `window:${win.browserWindowId}`,
              subgroupTitle: zh ? `窗口 ${windowOrdinal}` : `Window ${windowOrdinal}`,
            }
            : {}),
          params: {
            ...(win.profileId ? { profileId: win.profileId } : {}),
            ...(win.sessionId ? { sessionId: win.sessionId } : {}),
            ...(win.discoveredEndpointId ? { discoveredEndpointId: win.discoveredEndpointId } : {}),
            ...(win.discoveredEndpointId && !win.sessionId ? { explicitConnect: true } : {}),
            ...(win.targetId ? { targetId: win.targetId } : {}),
            ...(win.url ? { url: win.url } : {}),
            targetNodeId: win.nodeId,
            supportsDetachHide: true,
          },
        }
      })

      return {
        id: group.id,
        title: group.title,
        icon: group.icon,
        order: group.order,
        items,
      }
    })
}

/**
 * Create the `cordisx.conversation-pane/v1` provider descriptor for `@cordisx/plugin-browser-cdp`.
 */
export function createBrowserCdpPaneProvider(options: {
  readonly apiClient?: BrowserCdpApiClient | undefined
} = {}): ConversationPaneProvider {
  return {
    type: BROWSER_CDP_PANE_TYPE,
    title: '浏览器',
    description: '通过 CDP 连接本机或远端 Chrome，进行 DOM 评论批注与轻操作。',
    icon: 'host:globe',
    group: 'browser',
    order: 20,
    keepAlive: true,
    supportsRemoteNode: true,
    supportsReviewComments: true,
    canDetachHide: pane => {
      const view = readNonEmptyParam(pane, 'view')
      if (
        view === 'manage'
        || view === 'manage-pages'
        || view === 'manage-accounts'
        || view === 'manage-devices'
        || view === 'history'
      ) {
        return false
      }
      if (typeof pane.params?.supportsDetachHide === 'boolean') return pane.params.supportsDetachHide
      return Boolean(readNonEmptyParam(pane, 'sessionId') && readNonEmptyParam(pane, 'targetId'))
    },
    defaultScope: 'conversation',
    defaultParams: {},
    render: context => createElement(BrowserCdpPane, { context, apiClient: options.apiClient }),
    onClosePane: async (pane, mode) => {
      // 'hide' detaches the tab from the sidebar while leaving the real Chrome window/tab untouched.
      if (mode !== 'close') return
      const sessionId = readNonEmptyParam(pane, 'sessionId')
      const targetId = readNonEmptyParam(pane, 'targetId')
      if (!sessionId || !targetId) return
      const client = options.apiClient ?? createBrowserCdpApiClient()
      await client.closeTarget(sessionId, targetId).catch(() => {})
    },
    listLaunchTargets: async ctx => {
      const client = options.apiClient ?? createBrowserCdpApiClient()
      return await listBrowserLaunchTargets(client, ctx?.locale)
    },
  }
}

/**
 * Register the `browser-cdp` right-pane provider into Conversations' `cordisx.conversation-pane/v1`
 * runtime registry (or queue onto `globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__` if
 * `@cordisx/plugin-conversations` loads later).
 */
export function registerBrowserCdpPaneProvider(options: {
  readonly registry?: ConversationPaneRegistryV1 | undefined
  readonly apiClient?: BrowserCdpApiClient | undefined
} = {}): () => void {
  const provider = createBrowserCdpPaneProvider({ apiClient: options.apiClient })
  const targetRegistry = options.registry ?? globalThis.__CORDISX_CONVERSATION_PANE_REGISTRY_V1__

  if (targetRegistry) {
    return targetRegistry.register(provider)
  }

  const queue = (globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__ ??= [])
  const existingIdx = queue.findIndex(item => item.type === provider.type)
  if (existingIdx >= 0) {
    queue[existingIdx] = provider
  } else {
    queue.push(provider)
  }

  return () => {
    const activeRegistry = globalThis.__CORDISX_CONVERSATION_PANE_REGISTRY_V1__
    activeRegistry?.unregister?.(provider.type)
    const activeQueue = globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__
    if (activeQueue) {
      const idx = activeQueue.indexOf(provider)
      if (idx >= 0) activeQueue.splice(idx, 1)
    }
  }
}

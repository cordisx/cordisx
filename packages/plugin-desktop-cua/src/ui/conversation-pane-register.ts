import { createElement } from 'react'
import { createDesktopCuaPaneClient, type DesktopCuaPaneClient } from '../cua-pane-client.js'
import {
  canObserveDesktopCua,
  type ConversationPaneLaunchTarget,
  type ConversationPaneLaunchTargetGroup,
  type ConversationPaneProvider,
  type ConversationPaneRegistryV1,
  DESKTOP_CUA_PANE_TYPE,
} from '../types.js'
import { DesktopCuaPane } from './DesktopCuaPane.js'

declare global {
  var __CORDISX_CONVERSATION_PANE_REGISTRY_V1__: ConversationPaneRegistryV1 | undefined
  var __CORDISX_CONVERSATION_PANE_QUEUE_V1__: ConversationPaneProvider[] | undefined
}

export { DESKTOP_CUA_PANE_TYPE }

async function listDesktopLaunchTargets(
  client: DesktopCuaPaneClient,
  locale: string | undefined,
): Promise<readonly ConversationPaneLaunchTargetGroup[]> {
  const zh = (locale ?? 'zh-CN').toLowerCase().startsWith('zh')
  try {
    const nodes = await client.listMeshCuaNodes()
    const observable = nodes.filter(node => node.available && !node.offline && canObserveDesktopCua(node.accessLevel))
    if (observable.length === 0) return []

    const groups = await Promise.all(
      observable.map(async (node): Promise<ConversationPaneLaunchTargetGroup | undefined> => {
        const windows = await client
          .listWindows(node.nodeId, {}, { zoneId: node.zoneId, viaNodeId: node.viaNodeId })
          .catch(() => [])
        if (windows.length === 0) return undefined

        const items: ConversationPaneLaunchTarget[] = windows.map(win => {
          const cleanTitle = win.title.trim()
          const title = cleanTitle || win.appName
          const subtitle = cleanTitle && cleanTitle !== win.appName
            ? win.appName
            : win.bounds
            ? `${Math.round(win.bounds.width)}×${Math.round(win.bounds.height)}`
            : undefined
          const paneTitle = cleanTitle && cleanTitle !== win.appName ? `${win.appName} · ${cleanTitle}` : title
          return {
            id: `${DESKTOP_CUA_PANE_TYPE}:${node.nodeId}:${win.windowId}`,
            paneType: DESKTOP_CUA_PANE_TYPE,
            title,
            ...(subtitle ? { subtitle } : {}),
            paneTitle,
            targetNodeId: node.nodeId,
            params: {
              targetNodeId: node.nodeId,
              windowId: win.windowId,
              pid: win.pid,
              appName: win.appName,
              windowTitle: win.title,
              supportsDetachHide: true,
            },
          }
        })

        return {
          id: node.isSelf ? 'local' : node.nodeId,
          title: node.displayName?.trim() || (node.isSelf ? (zh ? '本机' : 'Local') : node.nodeId),
          icon: node.isSelf ? 'device-laptop' : 'device-desktop',
          order: node.isSelf ? 0 : 10,
          items,
        }
      }),
    )

    return groups
      .filter((group): group is ConversationPaneLaunchTargetGroup => group !== undefined)
      .sort((a, b) => (a.order ?? 10) - (b.order ?? 10) || a.title.localeCompare(b.title))
  } catch {
    return []
  }
}

/**
 * Create the `cordisx.conversation-pane/v1` provider descriptor for `@cordisx/plugin-desktop-cua`.
 */
export function createDesktopCuaPaneProvider(options: {
  readonly client?: DesktopCuaPaneClient | undefined
} = {}): ConversationPaneProvider {
  return {
    type: DESKTOP_CUA_PANE_TYPE,
    title: '桌面应用',
    description: '通过 Mesh desktop-cua 后台查看本机或远端原生桌面窗口，支持 AX 控件批注与零焦点窃取轻操作。',
    icon: 'host:monitor',
    group: 'desktop',
    order: 25,
    keepAlive: true,
    supportsRemoteNode: true,
    supportsReviewComments: true,
    canDetachHide: pane => {
      if (typeof pane.params?.view === 'string' && pane.params.view.trim().length > 0) return false
      if (typeof pane.params?.supportsDetachHide === 'boolean') return pane.params.supportsDetachHide
      return typeof pane.params?.windowId === 'number' && Number.isFinite(pane.params.windowId)
    },
    defaultScope: 'conversation',
    defaultParams: {},
    render: context => createElement(DesktopCuaPane, { context, client: options.client }),
    listLaunchTargets: async ctx => {
      const client = options.client ?? createDesktopCuaPaneClient()
      return await listDesktopLaunchTargets(client, ctx?.locale)
    },
  }
}

/**
 * Register the `desktop-cua` right-pane provider into Conversations' `cordisx.conversation-pane/v1`
 * runtime registry (or queue onto `globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__` if
 * `@cordisx/plugin-conversations` loads later).
 */
export function registerDesktopCuaPaneProvider(options: {
  readonly registry?: ConversationPaneRegistryV1 | undefined
  readonly client?: DesktopCuaPaneClient | undefined
} = {}): () => void {
  const provider = createDesktopCuaPaneProvider({ client: options.client })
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

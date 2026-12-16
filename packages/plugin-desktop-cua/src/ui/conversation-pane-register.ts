import { createElement } from 'react'
import type { DesktopCuaPaneClient } from '../cua-pane-client.js'
import { type ConversationPaneProvider, type ConversationPaneRegistryV1, DESKTOP_CUA_PANE_TYPE } from '../types.js'
import { DesktopCuaPane } from './DesktopCuaPane.js'

declare global {
  var __CORDISX_CONVERSATION_PANE_REGISTRY_V1__: ConversationPaneRegistryV1 | undefined
  var __CORDISX_CONVERSATION_PANE_QUEUE_V1__: ConversationPaneProvider[] | undefined
}

export { DESKTOP_CUA_PANE_TYPE }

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

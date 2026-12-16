import { createElement } from 'react'
import type {
  ConversationPaneCommandBusV1,
  ConversationPaneInstance,
  ConversationPaneProvider,
  ConversationPaneRegistryV1,
} from '../types.js'
import { type BrowserCdpApiClient, createBrowserCdpApiClient } from './browser-cdp-api.js'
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
      if (view === 'manage' || view === 'history') return false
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

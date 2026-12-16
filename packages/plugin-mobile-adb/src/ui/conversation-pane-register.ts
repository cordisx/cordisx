import { createElement } from 'react'
import type { MobileAdbClient } from '../mobile-adb-client.js'
import { type ConversationPaneProvider, type ConversationPaneRegistryV1, MOBILE_ADB_PANE_TYPE } from '../types.js'
import { MobileAdbPane } from './MobileAdbPane.js'

declare global {
  var __CORDISX_CONVERSATION_PANE_REGISTRY_V1__: ConversationPaneRegistryV1 | undefined
  var __CORDISX_CONVERSATION_PANE_QUEUE_V1__: ConversationPaneProvider[] | undefined
}

export { MOBILE_ADB_PANE_TYPE }

/**
 * Create the `cordisx.conversation-pane/v1` provider descriptor for `@cordisx/plugin-mobile-adb`.
 */
export function createMobileAdbPaneProvider(options: {
  readonly client?: MobileAdbClient | undefined
} = {}): ConversationPaneProvider {
  return {
    type: MOBILE_ADB_PANE_TYPE,
    title: '安卓手机',
    description: '通过 Mesh mobile-adb 查看本机或远端 USB/无线安卓设备，支持 uiautomator 控件批注与点击滑动轻操作。',
    icon: 'host:smartphone',
    group: 'mobile',
    order: 30,
    keepAlive: true,
    supportsRemoteNode: true,
    supportsReviewComments: true,
    canDetachHide: pane => {
      if (typeof pane.params?.view === 'string' && pane.params.view.trim().length > 0) return false
      if (typeof pane.params?.supportsDetachHide === 'boolean') return pane.params.supportsDetachHide
      const serial = typeof pane.params?.serial === 'string' ? pane.params.serial.trim() : ''
      const deviceId = typeof pane.params?.deviceId === 'string' ? pane.params.deviceId.trim() : ''
      return serial.length > 0 || deviceId.length > 0
    },
    defaultScope: 'conversation',
    defaultParams: {},
    render: context => createElement(MobileAdbPane, { context, client: options.client }),
  }
}

/**
 * Register the `mobile-adb` right-pane provider into Conversations' `cordisx.conversation-pane/v1`
 * runtime registry (or queue onto `globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__` if
 * `@cordisx/plugin-conversations` loads later).
 */
export function registerMobileAdbPaneProvider(options: {
  readonly registry?: ConversationPaneRegistryV1 | undefined
  readonly client?: MobileAdbClient | undefined
} = {}): () => void {
  const provider = createMobileAdbPaneProvider({ client: options.client })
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

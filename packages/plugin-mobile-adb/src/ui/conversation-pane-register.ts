import { createElement } from 'react'
import { createMobileAdbClient, type MobileAdbClient } from '../mobile-adb-client.js'
import {
  canObserveMobileAdb,
  type ConversationPaneLaunchTarget,
  type ConversationPaneLaunchTargetGroup,
  type ConversationPaneProvider,
  type ConversationPaneRegistryV1,
  MOBILE_ADB_PANE_TYPE,
} from '../types.js'
import { MobileAdbPane } from './MobileAdbPane.js'

declare global {
  var __CORDISX_CONVERSATION_PANE_REGISTRY_V1__: ConversationPaneRegistryV1 | undefined
  var __CORDISX_CONVERSATION_PANE_QUEUE_V1__: ConversationPaneProvider[] | undefined
}

export { MOBILE_ADB_PANE_TYPE }

async function listMobileLaunchTargets(
  client: MobileAdbClient,
  locale: string | undefined,
): Promise<readonly ConversationPaneLaunchTargetGroup[]> {
  const zh = (locale ?? 'zh-CN').toLowerCase().startsWith('zh')
  try {
    const nodes = await client.listMeshAdbNodes()
    const observable = nodes.filter(node => node.available && !node.offline && canObserveMobileAdb(node.accessLevel))
    if (observable.length === 0) return []

    const groups = await Promise.all(
      observable.map(async (node): Promise<ConversationPaneLaunchTargetGroup | undefined> => {
        const devices = await client
          .listDevices(node.nodeId, { zoneId: node.zoneId, viaNodeId: node.viaNodeId })
          .catch(() => [])
        const ready = devices.filter(device => device.state === 'device')
        if (ready.length === 0) return undefined

        const items: ConversationPaneLaunchTarget[] = ready.map(device => {
          const title = device.model?.trim() || device.displayName?.trim() || device.serial
          const carrierLabel = device.carrier === 'adb' || device.isTcp
            ? (zh ? '无线 ADB' : 'Wireless ADB')
            : 'USB'
          const subtitle = [
            carrierLabel,
            device.androidVersion ? `Android ${device.androidVersion}` : undefined,
            device.resolution,
            device.serial !== title ? device.serial : undefined,
          ]
            .filter(Boolean)
            .slice(0, 3)
            .join(' · ')
          return {
            id: `${MOBILE_ADB_PANE_TYPE}:${node.nodeId}:${device.serial}`,
            paneType: MOBILE_ADB_PANE_TYPE,
            title,
            ...(subtitle ? { subtitle } : {}),
            paneTitle: title,
            targetNodeId: node.nodeId,
            params: {
              targetNodeId: node.nodeId,
              serial: device.serial,
              deviceId: device.serial,
              ...(device.model ? { model: device.model } : {}),
              supportsDetachHide: true,
            },
          }
        })

        return {
          id: node.isSelf ? 'local' : node.nodeId,
          title: node.displayName?.trim() || (node.isSelf ? (zh ? '本机' : 'Local') : node.nodeId),
          icon: 'device-mobile',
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
    listLaunchTargets: async ctx => {
      const client = options.client ?? createMobileAdbClient()
      return await listMobileLaunchTargets(client, ctx?.locale)
    },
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

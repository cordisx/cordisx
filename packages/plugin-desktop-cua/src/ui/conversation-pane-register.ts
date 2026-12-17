import { createElement } from 'react'
import { createDesktopCuaPaneClient, type DesktopCuaPaneClient } from '../cua-pane-client.js'
import {
  canObserveDesktopCua,
  type ConversationPaneLaunchTarget,
  type ConversationPaneLaunchTargetGroup,
  type ConversationPaneProvider,
  type ConversationPaneRegistryV1,
  type CuaDisplayInfo,
  type CuaMeshNodeSummary,
  type CuaWindowInfo,
  DESKTOP_CUA_PANE_TYPE,
} from '../types.js'
import { formatDisplayLabel } from './desktop-cua-pane-utils.js'
import { DesktopCuaPane } from './DesktopCuaPane.js'

declare global {
  var __CORDISX_CONVERSATION_PANE_REGISTRY_V1__: ConversationPaneRegistryV1 | undefined
  var __CORDISX_CONVERSATION_PANE_QUEUE_V1__: ConversationPaneProvider[] | undefined
}

export { DESKTOP_CUA_PANE_TYPE }

const LAUNCH_MEDIA_TIMEOUT_MS = 1_200
const MAX_LAUNCH_THUMBNAILS_PER_NODE = 6

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(fallback)
      }
    }, timeoutMs)
    promise
      .then(value => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(value)
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(fallback)
        }
      })
  })
}

function buildNodeSettingsPath(node?: CuaMeshNodeSummary): string {
  if (node && !node.isSelf && node.nodeId) {
    return `/manager/mesh/nodes/${encodeURIComponent(node.nodeId)}`
  }
  return '/manager/mesh/nodes'
}

function buildSetupTarget(
  zh: boolean,
  node?: CuaMeshNodeSummary,
): ConversationPaneLaunchTarget {
  const nodeName = node?.displayName?.trim()
  const title = nodeName && node && !node.isSelf
    ? (zh ? `在「${nodeName}」启用桌面应用能力` : `Enable Desktop Apps on ${nodeName}`)
    : (zh ? '启用桌面应用能力' : 'Enable Desktop Apps')
  const subtitle = zh
    ? '在节点设置中开启桌面观察或交互权限后，即可直接查看并控制整屏桌面与应用窗口。点击前往设置'
    : 'Enable desktop view or interact permissions in Node Settings to view and control full desktops and app windows. Click to configure'
  return {
    id: `${DESKTOP_CUA_PANE_TYPE}:setup:${node?.nodeId ?? 'nodes'}`,
    paneType: DESKTOP_CUA_PANE_TYPE,
    title,
    subtitle,
    ...(node ? { targetNodeId: node.nodeId } : {}),
    navigatePath: buildNodeSettingsPath(node),
    params: {},
  }
}

async function listDesktopLaunchTargets(
  client: DesktopCuaPaneClient,
  locale: string | undefined,
): Promise<readonly ConversationPaneLaunchTargetGroup[]> {
  const zh = (locale ?? 'zh-CN').toLowerCase().startsWith('zh')
  try {
    const nodes = await client.listMeshCuaNodes()
    const observable = nodes.filter(node => node.available && !node.offline && canObserveDesktopCua(node.accessLevel))
    const unenabledOnline = nodes.filter(node =>
      !node.offline && !(node.available && canObserveDesktopCua(node.accessLevel))
    )

    // When no node has desktop-cua enabled yet, return a single direct-to-settings setup card.
    if (observable.length === 0) {
      const targetNode = unenabledOnline.length === 1 ? unenabledOnline[0] : undefined
      return [
        {
          id: targetNode ? (targetNode.isSelf ? 'local' : targetNode.nodeId) : 'setup',
          title: targetNode?.displayName?.trim() || (zh ? '桌面应用' : 'Desktop Apps'),
          icon: targetNode?.isSelf === false ? 'device-desktop' : 'device-laptop',
          order: 0,
          items: [buildSetupTarget(zh, targetNode)],
        },
      ]
    }

    const enabledGroups = await Promise.all(
      observable.map(async (node): Promise<ConversationPaneLaunchTargetGroup | undefined> => {
        const invokeOpts = { zoneId: node.zoneId, viaNodeId: node.viaNodeId }
        const [displays, windows, apps] = await Promise.all([
          client.listDisplays
            ? withTimeout<readonly CuaDisplayInfo[]>(
              client.listDisplays(node.nodeId, invokeOpts).catch(() => []),
              LAUNCH_MEDIA_TIMEOUT_MS,
              [],
            )
            : Promise.resolve<readonly CuaDisplayInfo[]>([]),
          client.listWindows(node.nodeId, {}, invokeOpts).catch(() => [] as readonly CuaWindowInfo[]),
          typeof client.listApps === 'function' && client.getAppIcons
            ? withTimeout(client.listApps(node.nodeId, invokeOpts).catch(() => []), LAUNCH_MEDIA_TIMEOUT_MS, [])
            : Promise.resolve([]),
        ])

        if (displays.length === 0 && windows.length === 0) return undefined

        // Resolve cached app icons + bounded thumbnails in parallel without ever blocking New Page
        const appIconPromise = client.getAppIcons && apps.length > 0 && windows.length > 0
          ? (() => {
            const names = new Set(windows.map(win => win.appName))
            const candidates = apps
              .filter(app => app.launchPath && names.has(app.name))
              .slice(0, 16)
              .map(app => ({ name: app.name, launchPath: app.launchPath }))
            return candidates.length > 0
              ? withTimeout<Readonly<Record<string, string>>>(
                client.getAppIcons(node.nodeId, candidates, invokeOpts).catch(() => ({})),
                LAUNCH_MEDIA_TIMEOUT_MS,
                {},
              )
              : Promise.resolve<Readonly<Record<string, string>>>({})
          })()
          : Promise.resolve({} as Readonly<Record<string, string>>)

        const displayThumbBudget = Math.min(displays.length, 2)
        const windowThumbBudget = Math.max(0, MAX_LAUNCH_THUMBNAILS_PER_NODE - displayThumbBudget)

        const displayThumbsPromise = client.getDesktopState && displayThumbBudget > 0
          ? Promise.all(
            displays.slice(0, displayThumbBudget).map(async display => {
              const snap = await withTimeout(
                client
                  .getDesktopState!(
                    node.nodeId,
                    { displayId: display.displayId, displayIndex: display.index, thumbnail: true, maxWidth: 320 },
                    invokeOpts,
                  )
                  .catch(() => undefined),
                LAUNCH_MEDIA_TIMEOUT_MS,
                undefined,
              )
              return [display.displayId, snap?.screenshotDataUrl] as const
            }),
          )
          : Promise.resolve([] as readonly (readonly [string, string | undefined])[])

        const windowThumbsPromise = client.getWindowThumbnail && windowThumbBudget > 0
          ? Promise.all(
            windows.slice(0, windowThumbBudget).map(async win => {
              const url = await withTimeout(
                client
                  .getWindowThumbnail!(
                    node.nodeId,
                    { pid: win.pid, windowId: win.windowId, maxWidth: 320 },
                    invokeOpts,
                  )
                  .catch(() => undefined),
                LAUNCH_MEDIA_TIMEOUT_MS,
                undefined,
              )
              return [win.windowId, url] as const
            }),
          )
          : Promise.resolve([] as readonly (readonly [number, string | undefined])[])

        const [appIcons, displayThumbEntries, windowThumbEntries] = await Promise.all([
          appIconPromise,
          displayThumbsPromise,
          windowThumbsPromise,
        ])
        const displayThumbs = new Map<string, string>()
        for (const [id, url] of displayThumbEntries) {
          if (url) displayThumbs.set(id, url)
        }
        const windowThumbs = new Map<number, string>()
        for (const [id, url] of windowThumbEntries) {
          if (url) windowThumbs.set(id, url)
        }

        const hasBothKinds = displays.length > 0 && windows.length > 0
        const displayItems: ConversationPaneLaunchTarget[] = displays.map(display => {
          const prefix = display.isMain
            ? (zh ? '主显示器' : 'Main Display')
            : (zh ? `显示器 ${display.index}` : `Display ${display.index}`)
          const cleanName = display.name.trim()
          const title = cleanName && cleanName !== 'Main Display' && cleanName !== `Display ${display.index}`
            ? `${prefix} · ${cleanName}`
            : prefix
          const subtitle = `${display.width}×${display.height} · ${zh ? '整屏桌面' : 'Full Desktop'}`
          const thumb = displayThumbs.get(display.displayId)
          return {
            id: `${DESKTOP_CUA_PANE_TYPE}:${node.nodeId}:display:${display.displayId}`,
            paneType: DESKTOP_CUA_PANE_TYPE,
            title,
            subtitle,
            ...(thumb ? { thumbnailDataUrl: thumb } : {}),
            ...(hasBothKinds ? { subgroupId: 'displays', subgroupTitle: zh ? '整屏桌面' : 'Displays' } : {}),
            paneTitle: formatDisplayLabel(display, zh),
            targetNodeId: node.nodeId,
            params: {
              targetNodeId: node.nodeId,
              targetKind: 'display',
              displayId: display.displayId,
              displayIndex: display.index,
              displayName: display.name,
              supportsDetachHide: true,
            },
          }
        })

        const windowItems: ConversationPaneLaunchTarget[] = windows.map(win => {
          const cleanTitle = win.title.trim()
          const title = cleanTitle || win.appName
          const subtitle = cleanTitle && cleanTitle !== win.appName
            ? win.appName
            : win.bounds
            ? `${Math.round(win.bounds.width)}×${Math.round(win.bounds.height)}`
            : undefined
          const paneTitle = cleanTitle && cleanTitle !== win.appName ? `${win.appName} · ${cleanTitle}` : title
          const thumb = windowThumbs.get(win.windowId)
          const iconUrl = appIcons[win.appName]
          return {
            id: `${DESKTOP_CUA_PANE_TYPE}:${node.nodeId}:${win.windowId}`,
            paneType: DESKTOP_CUA_PANE_TYPE,
            title,
            ...(subtitle ? { subtitle } : {}),
            ...(thumb ? { thumbnailDataUrl: thumb } : {}),
            ...(iconUrl ? { faviconUrl: iconUrl } : {}),
            ...(hasBothKinds ? { subgroupId: 'windows', subgroupTitle: zh ? '应用窗口' : 'Application Windows' } : {}),
            paneTitle,
            targetNodeId: node.nodeId,
            params: {
              targetNodeId: node.nodeId,
              targetKind: 'window',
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
          items: [...displayItems, ...windowItems],
        }
      }),
    )

    const unenabledGroups: ConversationPaneLaunchTargetGroup[] = unenabledOnline.map(node => ({
      id: node.isSelf ? 'local' : node.nodeId,
      title: node.displayName?.trim() || (node.isSelf ? (zh ? '本机' : 'Local') : node.nodeId),
      icon: node.isSelf ? 'device-laptop' : 'device-desktop',
      order: node.isSelf ? 5 : 20,
      items: [buildSetupTarget(zh, node)],
    }))

    return [
      ...enabledGroups.filter((group): group is ConversationPaneLaunchTargetGroup => group !== undefined),
      ...unenabledGroups,
    ]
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
    description: '通过 Mesh desktop-cua 后台查看本机或远端整屏桌面与原生窗口，支持 AX 控件批注与零焦点窃取轻操作。',
    icon: 'host:monitor',
    group: 'desktop',
    order: 25,
    keepAlive: true,
    supportsRemoteNode: true,
    supportsReviewComments: true,
    canDetachHide: pane => {
      if (typeof pane.params?.view === 'string' && pane.params.view.trim().length > 0) return false
      if (typeof pane.params?.supportsDetachHide === 'boolean') return pane.params.supportsDetachHide
      if (pane.params?.targetKind === 'display' && typeof pane.params?.displayId === 'string') return true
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

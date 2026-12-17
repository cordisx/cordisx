import { describe, expect, it, vi } from 'vitest'
import type { BrowserCdpApiClient } from '../packages/plugin-browser-cdp/src/ui/browser-cdp-api.js'
import { createBrowserCdpPaneProvider } from '../packages/plugin-browser-cdp/src/ui/conversation-pane-register.js'
import type { DesktopCuaPaneClient } from '../packages/plugin-desktop-cua/src/cua-pane-client.js'
import { createDesktopCuaPaneProvider } from '../packages/plugin-desktop-cua/src/ui/conversation-pane-register.js'
import type { MobileAdbClient } from '../packages/plugin-mobile-adb/src/mobile-adb-client.js'
import { createMobileAdbPaneProvider } from '../packages/plugin-mobile-adb/src/ui/conversation-pane-register.js'

describe('Pane providers listLaunchTargets contract (#1696)', () => {
  it('browser-cdp returns grouped open windows with canonical local id, lazy thumbnail enrichment, and incognito privacy', async () => {
    const apiClient = {
      listOpenWindows: vi.fn(async () => [
        {
          id: 'session:bs-1:t-gh',
          nodeId: 'node-mac-1',
          nodeLabel: '本机 · MacBook Pro',
          isLocalNode: true,
          browserName: 'Google Chrome',
          accountLabel: 'Alice Lin',
          accountAvatarUrl: 'data:image/png;base64,AVATAR',
          sessionId: 'bs-1',
          profileId: 'managed-work',
          targetId: 't-gh',
          title: 'GitHub - cordisx/cordisx',
          url: 'https://github.com/cordisx/cordisx',
          faviconDataUrl: 'data:image/png;base64,FAV',
        },
        {
          id: 'discovered:ep-1:t-mdn',
          nodeId: 'node-mac-1',
          nodeLabel: '本机 · MacBook Pro',
          isLocalNode: true,
          browserName: 'Arc Browser',
          accountLabel: 'Incognito',
          incognito: true,
          discoveredEndpointId: 'ep-1',
          targetId: 't-mdn',
          title: 'MDN Web Docs',
          url: 'https://developer.mozilla.org/en-US/docs/Web',
        },
        {
          id: 'session:bs-remote:t-1',
          nodeId: 'node-studio',
          nodeLabel: 'Studio Mac',
          isLocalNode: false,
          browserName: 'Microsoft Edge',
          accountLabel: 'Design Review',
          sessionId: 'bs-remote',
          targetId: 't-1',
          title: 'Design Spec',
          url: 'https://cordisx.dev/spec',
          thumbnailDataUrl: 'data:image/jpeg;base64,EXISTING',
        },
      ]),
      getThumbnail: vi.fn(async () => ({ thumbnailDataUrl: 'data:image/jpeg;base64,LAZY_THUMB' })),
    } as unknown as BrowserCdpApiClient

    const provider = createBrowserCdpPaneProvider({ apiClient })
    const groups = await provider.listLaunchTargets!({ locale: 'zh-CN' })

    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ id: 'local', title: '本机 · MacBook Pro', icon: 'device-laptop', order: 0 })
    expect(groups[0]!.items).toHaveLength(2)
    expect(groups[0]!.items[0]).toMatchObject({
      paneType: 'browser-cdp',
      title: 'GitHub - cordisx/cordisx',
      subtitle: 'github.com/cordisx/cordisx',
      browserBrand: 'chrome',
      faviconUrl: 'data:image/png;base64,FAV',
      thumbnailDataUrl: 'data:image/jpeg;base64,LAZY_THUMB',
      accountAvatarUrl: 'data:image/png;base64,AVATAR',
      paneTitle: 'GitHub - cordisx/cordisx',
      targetNodeId: 'node-mac-1',
      params: {
        profileId: 'managed-work',
        sessionId: 'bs-1',
        targetId: 't-gh',
        url: 'https://github.com/cordisx/cordisx',
        targetNodeId: 'node-mac-1',
        supportsDetachHide: true,
      },
    })

    // Incognito/anonymous windows strictly omit account avatar & initials
    const incognitoItem = groups[0]!.items[1]!
    expect(incognitoItem.browserBrand).toBe('arc')
    expect(incognitoItem.accountAvatarUrl).toBeUndefined()
    expect(incognitoItem.accountInitials).toBeUndefined()
    expect(incognitoItem.params).toMatchObject({
      discoveredEndpointId: 'ep-1',
      targetId: 't-mdn',
      supportsDetachHide: true,
    })

    expect(groups[1]).toMatchObject({ id: 'node-studio', title: 'Studio Mac', icon: 'device-desktop', order: 10 })
    expect(groups[1]!.items[0]).toMatchObject({
      browserBrand: 'edge',
      accountInitials: 'DR',
      thumbnailDataUrl: 'data:image/jpeg;base64,EXISTING',
    })
  })

  it('desktop-cua enumerates displays + windows with thumbnails/icons and includes navigatePath setup card for unenabled paired nodes', async () => {
    const client = {
      listMeshCuaNodes: vi.fn(async () => [
        {
          nodeId: 'node-mac-1',
          displayName: 'MacBook Pro',
          isSelf: true,
          available: true,
          accessLevel: 'interact' as const,
        },
        {
          nodeId: 'node-disabled',
          displayName: 'Locked Box',
          isSelf: false,
          available: true,
          accessLevel: 'disabled' as const,
        },
        {
          nodeId: 'node-remote',
          displayName: 'Studio Mac',
          isSelf: false,
          available: true,
          accessLevel: 'view-only' as const,
        },
      ]),
      listDisplays: vi.fn(async (nodeId: string) =>
        nodeId === 'node-mac-1'
          ? [
            {
              displayId: '2',
              index: 1,
              name: 'P32A2V',
              width: 1920,
              height: 1080,
              scaleFactor: 2,
              isMain: true,
            },
          ]
          : []
      ),
      listWindows: vi.fn(async (nodeId: string) =>
        nodeId === 'node-mac-1'
          ? [{
            windowId: 10725,
            pid: 844,
            appName: 'Feishu',
            title: '架构评审',
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          }]
          : [{ windowId: 2048, pid: 500, appName: 'Xcode', title: '' }]
      ),
      listApps: vi.fn(
        async () => [{ pid: 844, name: 'Feishu', launchPath: '/Applications/Feishu.app', running: true }],
      ),
      getAppIcons: vi.fn(async () => ({ Feishu: 'data:image/png;base64,FEISHU_ICON' })),
      getDesktopState: vi.fn(async () => ({
        pid: 0,
        windowId: 0,
        screenshotDataUrl: 'data:image/jpeg;base64,DISPLAY_THUMB',
        screenshotWidth: 320,
        screenshotHeight: 180,
        scaleFactor: 1,
        nodes: [],
        capturedAtMs: 1,
      })),
      getWindowThumbnail: vi.fn(async () => 'data:image/jpeg;base64,WIN_THUMB'),
    } as unknown as DesktopCuaPaneClient

    const provider = createDesktopCuaPaneProvider({ client })
    const groups = await provider.listLaunchTargets!({ locale: 'zh-CN' })

    expect(client.listWindows).toHaveBeenCalledTimes(2)
    expect(groups).toHaveLength(3)
    expect(groups[0]).toMatchObject({ id: 'local', title: 'MacBook Pro', icon: 'device-laptop', order: 0 })
    // First item is Full Desktop Display with thumbnail; second item is App Window with thumbnail + app icon
    expect(groups[0]!.items[0]).toMatchObject({
      paneType: 'desktop-cua',
      title: '主显示器 · P32A2V',
      subtitle: '1920×1080 · 整屏桌面',
      thumbnailDataUrl: 'data:image/jpeg;base64,DISPLAY_THUMB',
      subgroupId: 'displays',
      subgroupTitle: '整屏桌面',
      targetNodeId: 'node-mac-1',
      params: {
        targetNodeId: 'node-mac-1',
        targetKind: 'display',
        displayId: '2',
        displayIndex: 1,
        displayName: 'P32A2V',
        supportsDetachHide: true,
      },
    })
    expect(groups[0]!.items[1]).toMatchObject({
      paneType: 'desktop-cua',
      title: '架构评审',
      subtitle: 'Feishu',
      thumbnailDataUrl: 'data:image/jpeg;base64,WIN_THUMB',
      faviconUrl: 'data:image/png;base64,FEISHU_ICON',
      subgroupId: 'windows',
      subgroupTitle: '应用窗口',
      paneTitle: 'Feishu · 架构评审',
      targetNodeId: 'node-mac-1',
      params: {
        targetNodeId: 'node-mac-1',
        targetKind: 'window',
        windowId: 10725,
        pid: 844,
        appName: 'Feishu',
        windowTitle: '架构评审',
        supportsDetachHide: true,
      },
    })
    expect(groups[1]).toMatchObject({ id: 'node-remote', title: 'Studio Mac', icon: 'device-desktop', order: 10 })
    expect(groups[1]!.items[0]).toMatchObject({ title: 'Xcode', paneTitle: 'Xcode' })
    // Unenabled paired remote node gets a direct-to-settings navigatePath card
    expect(groups[2]).toMatchObject({ id: 'node-disabled', title: 'Locked Box', icon: 'device-desktop', order: 20 })
    expect(groups[2]!.items[0]).toMatchObject({
      paneType: 'desktop-cua',
      navigatePath: '/manager/mesh/nodes/node-disabled',
    })

    // canDetachHide supports display targets too
    expect(
      provider.canDetachHide?.({
        paneId: 'd-disp',
        type: 'desktop-cua',
        title: '主显示器',
        params: { targetKind: 'display', displayId: '2' },
        scope: 'conversation',
      }),
    ).toBe(true)
  })

  it('desktop-cua and mobile-adb return direct-to-settings navigatePath setup cards when no nodes are enabled', async () => {
    const desktopProvider = createDesktopCuaPaneProvider({
      client: {
        listMeshCuaNodes: vi.fn(async () => [
          {
            nodeId: 'self',
            displayName: 'MacBook Pro',
            isSelf: true,
            available: true,
            accessLevel: 'disabled' as const,
          },
        ]),
      } as unknown as DesktopCuaPaneClient,
    })
    const mobileProvider = createMobileAdbPaneProvider({
      client: {
        listMeshAdbNodes: vi.fn(async () => [
          {
            nodeId: 'node-remote-adb',
            displayName: 'Lab Mac',
            isSelf: false,
            available: true,
            accessLevel: 'disabled' as const,
          },
        ]),
      } as unknown as MobileAdbClient,
    })

    const desktopGroups = await desktopProvider.listLaunchTargets!({ locale: 'zh-CN' })
    expect(desktopGroups).toHaveLength(1)
    expect(desktopGroups[0]!.items[0]).toMatchObject({
      paneType: 'desktop-cua',
      title: '启用桌面应用能力',
      navigatePath: '/manager/mesh/nodes',
    })
    expect(desktopGroups[0]!.items[0]!.subtitle).toContain('节点设置')

    const mobileGroups = await mobileProvider.listLaunchTargets!({ locale: 'zh-CN' })
    expect(mobileGroups).toHaveLength(1)
    expect(mobileGroups[0]!.items[0]).toMatchObject({
      paneType: 'mobile-adb',
      navigatePath: '/manager/mesh/nodes/node-remote-adb',
    })
    expect(mobileGroups[0]!.items[0]!.subtitle).toContain('ADB')
  })

  it('mobile-adb enumerates ready Android devices across observable Mesh ADB nodes with canonical local grouping', async () => {
    const client = {
      listMeshAdbNodes: vi.fn(async () => [
        {
          nodeId: 'node-mac-1',
          displayName: 'MacBook Pro',
          isSelf: true,
          available: true,
          accessLevel: 'full-control' as const,
        },
        {
          nodeId: 'node-offline',
          displayName: 'Offline Box',
          isSelf: false,
          available: true,
          offline: true,
          accessLevel: 'interact' as const,
        },
      ]),
      listDevices: vi.fn(async () => [
        {
          serial: 'R5CT123',
          state: 'device' as const,
          carrier: 'usb' as const,
          isTcp: false,
          displayName: 'Pixel 9 (R5CT123)',
          model: 'Pixel 9',
          androidVersion: '15',
          resolution: '1080x2400',
        },
        {
          serial: 'OFFLINE-1',
          state: 'offline' as const,
          carrier: 'adb' as const,
          isTcp: true,
          displayName: 'Offline Phone',
        },
      ]),
    } as unknown as MobileAdbClient

    const provider = createMobileAdbPaneProvider({ client })
    const groups = await provider.listLaunchTargets!({ locale: 'zh-CN' })

    expect(client.listDevices).toHaveBeenCalledTimes(1)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ id: 'local', title: 'MacBook Pro', icon: 'device-mobile', order: 0 })
    expect(groups[0]!.items).toHaveLength(1)
    expect(groups[0]!.items[0]).toMatchObject({
      paneType: 'mobile-adb',
      title: 'Pixel 9',
      subtitle: 'USB · Android 15 · 1080x2400',
      paneTitle: 'Pixel 9',
      targetNodeId: 'node-mac-1',
      params: {
        targetNodeId: 'node-mac-1',
        serial: 'R5CT123',
        deviceId: 'R5CT123',
        model: 'Pixel 9',
        supportsDetachHide: true,
      },
    })
  })

  it('returns [] gracefully on network/RPC errors across all three pane plugins without throwing', async () => {
    const browserProvider = createBrowserCdpPaneProvider({
      apiClient: {
        listOpenWindows: vi.fn(async () => {
          throw new Error('offline')
        }),
      } as unknown as BrowserCdpApiClient,
    })
    const desktopProvider = createDesktopCuaPaneProvider({
      client: {
        listMeshCuaNodes: vi.fn(async () => {
          throw new Error('mesh down')
        }),
      } as unknown as DesktopCuaPaneClient,
    })
    const mobileProvider = createMobileAdbPaneProvider({
      client: {
        listMeshAdbNodes: vi.fn(async () => {
          throw new Error('adb down')
        }),
      } as unknown as MobileAdbClient,
    })

    await expect(browserProvider.listLaunchTargets!({ locale: 'zh-CN' })).resolves.toEqual([])
    await expect(desktopProvider.listLaunchTargets!({ locale: 'zh-CN' })).resolves.toEqual([])
    await expect(mobileProvider.listLaunchTargets!({ locale: 'zh-CN' })).resolves.toEqual([])
  })
})

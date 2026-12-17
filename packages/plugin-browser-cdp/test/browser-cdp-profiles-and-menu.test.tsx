// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { BrowserMeshNodeSummary, ConversationPaneRenderContext, PublicBrowserProfile } from '../src/types.js'
import {
  dispatchOpenBrowserHistoryTabCommand,
  dispatchOpenBrowserManageAccountsTabCommand,
  dispatchOpenBrowserManageDevicesTabCommand,
  dispatchOpenBrowserManagePagesTabCommand,
  dispatchOpenBrowserManageTabCommand,
} from '../src/ui/browser-cdp-pane-utils.js'
import { BrowserCdpToolbar, type BrowserCdpToolbarProps } from '../src/ui/BrowserCdpToolbar.js'
import {
  type BrowserCdpApiClient,
  BrowserCdpPane,
  BrowserProfilesPage,
  type BrowserProfilesResponse,
} from '../src/ui/index.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function createBaseToolbarProps(overrides: Partial<BrowserCdpToolbarProps> = {}): BrowserCdpToolbarProps {
  return {
    zh: true,
    nodes: [{ nodeId: 'self', displayName: '本机', isSelf: true }],
    selectedNodeId: 'self',
    profiles: [],
    discovered: [],
    selectedSource: '',
    urlInput: '',
    mode: 'interact',
    viewportMode: 'fit-pane',
    zoomPercent: 100,
    isFullscreen: false,
    historyEntries: [],
    onSelectNode: vi.fn(),
    onSelectSource: vi.fn(),
    onNavigate: vi.fn(),
    onCopyUrl: vi.fn(),
    onOpenExternalUrl: vi.fn(),
    onOpenHistoryUrl: vi.fn(),
    onOpenAllHistory: vi.fn(),
    onZoomChange: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onUrlInputChange: vi.fn(),
    onModeChange: vi.fn(),
    onToggleViewportMode: vi.fn(),
    onNewPage: vi.fn(),
    onSelectPage: vi.fn(),
    onOpenManagePages: vi.fn(),
    onOpenManageAccounts: vi.fn(),
    onOpenManageDevices: vi.fn(),
    onNavigateToSettings: vi.fn(),
    ...overrides,
  }
}

const SAMPLE_PROFILES: readonly PublicBrowserProfile[] = [
  {
    id: 'local-chrome-discover',
    name: '本机 Chrome 自动发现',
    description: '扫描 DevToolsActivePort，免重启连接',
    mode: 'auto-discover',
    enabled: true,
    hasCdpUrl: false,
    autoDiscoverPorts: [9222],
    viewportMode: 'fit-pane',
    meshAccessLevel: 'comment-inspect',
    layer: 'default',
    locked: false,
    overridden: false,
  },
  {
    id: 'managed-qa',
    name: '隔离审查 Chrome',
    description: '独立 user-data-dir 托管启动',
    mode: 'managed-launch',
    enabled: true,
    hasCdpUrl: false,
    viewportMode: 'fit-pane',
    meshAccessLevel: 'comment-inspect',
    layer: 'user',
    locked: false,
    overridden: false,
  },
]

describe('BrowserCdpToolbar divider restraint, singleton pane commands, and BrowserProfilesPage toolbar sizing', () => {
  let container: HTMLElement
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    container = document.getElementById('root')!
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(container)
    delete globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    document.body.innerHTML = ''
    delete globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  })

  it('renders 3 top-level menu rows (页面 / 账号 / 设备) with concise labels and clean Pages submenu divider restraint', async () => {
    const onNewPage = vi.fn()
    const onSelectPage = vi.fn()
    const onOpenManagePages = vi.fn()

    await act(async () => {
      root.render(
        React.createElement(
          BrowserCdpToolbar,
          createBaseToolbarProps({
            nodes: [],
            profiles: [],
            discovered: [],
            pages: [],
            onNewPage,
            onSelectPage,
            onOpenManagePages,
          }),
        ),
      )
    })

    const trigger = container.querySelector('[data-action="browser-instance-menu"]') as HTMLButtonElement
    await act(async () => {
      trigger.click()
    })

    const popover = document.body.querySelector('[data-browser-connection-popover="true"]') as HTMLElement
    expect(popover).not.toBeNull()
    const rows = [...popover.querySelectorAll('[data-menu-row]')]
    expect(rows.map(r => r.getAttribute('data-menu-row'))).toEqual(['page', 'account', 'device'])
    expect(rows.map(r => r.textContent?.trim())).toEqual(['页面', '账号', '设备'])
    // Concise terminology: NEVER "选择账号", "切换页面", or "管理设备与账号"
    expect(popover.textContent).not.toContain('选择账号')
    expect(popover.textContent).not.toContain('切换页面')
    expect(popover.textContent).not.toContain('管理设备与账号')

    // Click 页面 -> submenu with 新建页面 + 管理页面 and NO divider when pages list is empty
    await act(async () => {
      ;(rows[0] as HTMLButtonElement).click()
    })
    const emptyPageSubmenu = document.body.querySelector('[data-browser-page-submenu="true"]') as HTMLElement
    expect(emptyPageSubmenu).not.toBeNull()
    expect(emptyPageSubmenu.querySelector('[data-action="menu-new-page"]')?.textContent?.trim()).toBe('新建页面')
    expect(emptyPageSubmenu.querySelector('[data-action="open-manage-pages"]')?.textContent?.trim()).toBe('管理页面')
    expect(emptyPageSubmenu.querySelector('.cxb-browser-menu-divider')).toBeNull()
    expect(emptyPageSubmenu.querySelector('.cxb-submenu-scroll')).toBeNull()

    // Populate pages -> divider + selectable pages appear
    const samplePages = [
      { id: 't-1', title: 'GitHub', url: 'https://github.com/', sessionId: 'bs-1', targetId: 't-1', active: true },
      { id: 't-2', title: 'MDN Docs', url: 'https://developer.mozilla.org/', sessionId: 'bs-1', targetId: 't-2' },
    ]
    await act(async () => {
      root.render(
        React.createElement(
          BrowserCdpToolbar,
          createBaseToolbarProps({
            pages: samplePages,
            activePageId: 't-1',
            onNewPage,
            onSelectPage,
            onOpenManagePages,
          }),
        ),
      )
    })

    const populatedPageSubmenu = document.body.querySelector('[data-browser-page-submenu="true"]') as HTMLElement
    expect(populatedPageSubmenu).not.toBeNull()
    expect(populatedPageSubmenu.querySelector('.cxb-browser-menu-divider')).not.toBeNull()
    const pageOptions = populatedPageSubmenu.querySelectorAll('[data-page-option]')
    expect(pageOptions).toHaveLength(2)

    await act(async () => {
      ;(pageOptions[1] as HTMLButtonElement).click()
    })
    expect(onSelectPage).toHaveBeenCalledWith(samplePages[1])
  })

  it('omits the divider under 管理账号 when account submenu list is empty and renders it when non-empty', async () => {
    await act(async () => {
      root.render(React.createElement(BrowserCdpToolbar, createBaseToolbarProps({ profiles: [], discovered: [] })))
    })

    const trigger = container.querySelector('[data-action="browser-instance-menu"]') as HTMLButtonElement
    await act(async () => {
      trigger.click()
    })
    const accountRow = document.body.querySelector('[data-menu-row="account"]') as HTMLButtonElement
    await act(async () => {
      accountRow.click()
    })

    const emptySubmenu = document.body.querySelector('[data-browser-account-submenu="true"]') as HTMLElement
    expect(emptySubmenu).not.toBeNull()
    const manageAccountsBtn = emptySubmenu.querySelector('[data-action="open-manage-accounts"]')
    expect(manageAccountsBtn?.textContent?.trim()).toBe('管理账号')
    expect(emptySubmenu.textContent).not.toContain('管理设备与账号')
    expect(emptySubmenu.querySelector('.cxb-browser-menu-divider')).toBeNull()
    expect(emptySubmenu.querySelector('.cxb-submenu-scroll')).toBeNull()

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpToolbar, createBaseToolbarProps({ profiles: SAMPLE_PROFILES, discovered: [] })),
      )
    })

    const populatedSubmenu = document.body.querySelector('[data-browser-account-submenu="true"]') as HTMLElement
    expect(populatedSubmenu).not.toBeNull()
    expect(populatedSubmenu.querySelector('.cxb-browser-menu-divider')).not.toBeNull()
    expect(populatedSubmenu.querySelectorAll('[data-account-option]')).toHaveLength(2)
  })

  it('omits the divider under 管理设备 when device submenu list is empty and renders it when nodes exist', async () => {
    await act(async () => {
      root.render(React.createElement(BrowserCdpToolbar, createBaseToolbarProps({ nodes: [] })))
    })

    const trigger = container.querySelector('[data-action="browser-instance-menu"]') as HTMLButtonElement
    await act(async () => {
      trigger.click()
    })
    const deviceRow = document.body.querySelector('[data-menu-row="device"]') as HTMLButtonElement
    await act(async () => {
      deviceRow.click()
    })

    const emptyDeviceSubmenu = document.body.querySelector('[data-browser-device-submenu="true"]') as HTMLElement
    expect(emptyDeviceSubmenu).not.toBeNull()
    const manageDevicesBtn = emptyDeviceSubmenu.querySelector('[data-action="open-manage-devices"]')
    expect(manageDevicesBtn?.textContent?.trim()).toBe('管理设备')
    expect(emptyDeviceSubmenu.textContent).not.toContain('管理设备与账号')
    expect(emptyDeviceSubmenu.querySelector('.cxb-browser-menu-divider')).toBeNull()
    expect(emptyDeviceSubmenu.querySelector('.cxb-submenu-scroll')).toBeNull()

    const populatedNodes: readonly BrowserMeshNodeSummary[] = [
      { nodeId: 'self', displayName: '本机', isSelf: true },
      { nodeId: 'node-mac-studio', displayName: 'Mac Studio', isSelf: false },
    ]
    await act(async () => {
      root.render(React.createElement(BrowserCdpToolbar, createBaseToolbarProps({ nodes: populatedNodes })))
    })

    const populatedDeviceSubmenu = document.body.querySelector('[data-browser-device-submenu="true"]') as HTMLElement
    expect(populatedDeviceSubmenu).not.toBeNull()
    expect(populatedDeviceSubmenu.querySelector('.cxb-browser-menu-divider')).not.toBeNull()
    expect(populatedDeviceSubmenu.querySelectorAll('[data-device-option]')).toHaveLength(2)
  })

  it('dispatches distinct dedupeKey and reuseExisting for manage-pages, manage-accounts, manage-devices, legacy manage, and history tabs', () => {
    const dispatched: unknown[] = []
    globalThis.__CORDISX_PANE_COMMAND_BUS_V1__ = {
      dispatch: cmd => {
        dispatched.push(cmd)
      },
    }

    expect(dispatchOpenBrowserManagePagesTabCommand(true)).toBe(true)
    expect(dispatchOpenBrowserManageAccountsTabCommand(true)).toBe(true)
    expect(dispatchOpenBrowserManageDevicesTabCommand(true)).toBe(true)
    expect(dispatchOpenBrowserManageTabCommand(true)).toBe(true)
    expect(dispatchOpenBrowserHistoryTabCommand(true)).toBe(true)

    expect(dispatched).toEqual([
      expect.objectContaining({
        action: 'open',
        type: 'browser-cdp',
        title: '页面管理',
        params: { view: 'manage-pages', supportsDetachHide: false },
        dedupeKey: 'browser-cdp:manage-pages',
        reuseExisting: true,
      }),
      expect.objectContaining({
        action: 'open',
        type: 'browser-cdp',
        title: '账号管理',
        params: { view: 'manage-accounts', supportsDetachHide: false },
        dedupeKey: 'browser-cdp:manage-accounts',
        reuseExisting: true,
      }),
      expect.objectContaining({
        action: 'open',
        type: 'browser-cdp',
        title: '设备管理',
        params: { view: 'manage-devices', supportsDetachHide: false },
        dedupeKey: 'browser-cdp:manage-devices',
        reuseExisting: true,
      }),
      expect.objectContaining({
        action: 'open',
        type: 'browser-cdp',
        title: '账号管理',
        params: { view: 'manage-accounts', supportsDetachHide: false },
        dedupeKey: 'browser-cdp:manage-accounts',
        reuseExisting: true,
      }),
      expect.objectContaining({
        action: 'open',
        type: 'browser-cdp',
        title: '历史记录',
        params: { view: 'history', supportsDetachHide: false },
        dedupeKey: 'browser-cdp:history',
        reuseExisting: true,
      }),
    ])
  })

  it('renders dedicated manage-pages and manage-devices views and keeps legacy view="manage" backward-compatible', async () => {
    const initialProfilesData: BrowserProfilesResponse = {
      profiles: SAMPLE_PROFILES,
      lockedIds: [],
      canManagePlatform: true,
      canLaunchPrivileged: true,
      canManageProfiles: true,
      canComment: true,
      canInteract: true,
      meshAttached: true,
      localNodeId: 'self',
    }
    const api = {
      listProfiles: vi.fn(async () => initialProfilesData),
      listMeshNodes: vi.fn(async () => [
        { nodeId: 'self', displayName: 'MacBook Pro', isSelf: true, health: 'healthy' as const },
        { nodeId: 'node-studio', displayName: 'Mac Studio', isSelf: false, health: 'healthy' as const },
      ]),
      listOpenWindows: vi.fn(async () => [
        {
          id: 'win-1',
          sessionId: 'bs-1',
          targetId: 't-1',
          title: 'CordisX Docs',
          url: 'https://cordisx.dev/docs',
          profileId: 'local-chrome-discover',
          browserName: 'Google Chrome',
        },
      ]),
      listSessions: vi.fn(async () => []),
      startSession: vi.fn(),
    } as unknown as BrowserCdpApiClient

    const baseCtx: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-view',
        type: 'browser-cdp',
        title: '页面管理',
        params: { view: 'manage-pages' },
        scope: 'conversation',
      },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    // 1. manage-pages view
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, { key: 'mp', context: baseCtx, apiClient: api, disableWebSocket: true }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-browser-manage-pages-view="true"]')).not.toBeNull()
    expect(container.textContent).toContain('页面管理')
    expect(container.textContent).toContain('CordisX Docs')

    // 2. manage-devices view
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'md',
          context: { ...baseCtx, pane: { ...baseCtx.pane, params: { view: 'manage-devices' } } },
          apiClient: api,
          disableWebSocket: true,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-browser-manage-devices-view="true"]')).not.toBeNull()
    expect(container.textContent).toContain('设备管理')
    expect(container.textContent).toContain('Mac Studio')

    // 3. legacy view="manage" still renders BrowserProfilesPage cleanly
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'legacy-m',
          context: { ...baseCtx, pane: { ...baseCtx.pane, params: { view: 'manage' } } },
          apiClient: api,
          disableWebSocket: true,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-browser-manage-pane="true"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="新建浏览器配置"]')).not.toBeNull()
  })

  it('uses medium (32px) FilterToolbar IconButtons on BrowserProfilesPage and small (28px) row actions', async () => {
    const initialData: BrowserProfilesResponse = {
      profiles: SAMPLE_PROFILES,
      lockedIds: [],
      canManagePlatform: true,
      canLaunchPrivileged: true,
      canManageProfiles: true,
      canComment: true,
      canInteract: true,
      meshAttached: true,
      localNodeId: 'self',
    }
    const api = {
      listProfiles: vi.fn(async () => initialData),
    } as unknown as BrowserCdpApiClient

    await act(async () => {
      root.render(
        React.createElement(BrowserProfilesPage, {
          locale: 'zh-CN',
          apiClient: api,
          initialData,
        }),
      )
    })

    const scanBtn = container.querySelector('button[aria-label="扫描本机运行中的 Chrome"]') as HTMLButtonElement
    const createBtn = container.querySelector('button[aria-label="新建浏览器配置"]') as HTMLButtonElement
    expect(scanBtn).not.toBeNull()
    expect(scanBtn.getAttribute('data-size')).toBe('medium')
    expect(createBtn).not.toBeNull()
    expect(createBtn.getAttribute('data-size')).toBe('medium')

    const editBtn = container.querySelector('button[aria-label="编辑 隔离审查 Chrome"]') as HTMLButtonElement
    const deleteBtn = container.querySelector('button[aria-label="删除 隔离审查 Chrome"]') as HTMLButtonElement
    expect(editBtn?.getAttribute('data-size')).toBe('small')
    expect(deleteBtn?.getAttribute('data-size')).toBe('small')

    // Host CSS contract: FilterToolbar actions & medium ActionGroup slots map to --cx-header-control-size (32px).
    const actionGroupCss = readFileSync(
      path.join(REPO_ROOT, 'packages/cli/src/renderer/host-ui/action-group.css'),
      'utf8',
    )
    const searchCss = readFileSync(path.join(REPO_ROOT, 'packages/cli/src/renderer/host-ui/search.css'), 'utf8')
    const detailsCss = readFileSync(
      path.join(REPO_ROOT, 'packages/cli/src/renderer/manager/manager-details.css'),
      'utf8',
    )
    expect(actionGroupCss).toContain('.cxh-action-slot:has(> .cxr-ui-icon-button[data-size="medium"])')
    expect(actionGroupCss).toContain('--cx-action-size: var(--cx-header-control-size, 32px)')
    expect(searchCss).toContain('.cxr-ui-filter-toolbar > .cxh-search-toolbar-actions')
    expect(searchCss).toContain('--cx-action-size: var(--cx-header-control-size, 32px)')
    expect(detailsCss).toContain('word-break: break-all')
    expect(detailsCss).toContain('overflow-wrap: anywhere')
  })

  it('gives all 6 BrowserCdpToolbar IconButtons uniform medium (32px) sizing and 24x24 Lucide optical grid 16x16 SVGs', async () => {
    await act(async () => {
      root.render(React.createElement(BrowserCdpToolbar, createBaseToolbarProps()))
    })

    const actions = [
      'browser-instance-menu',
      'nav-back',
      'nav-forward',
      'nav-reload',
      'toggle-annotate-mode',
      'browser-settings-menu',
    ]
    for (const action of actions) {
      const btn = container.querySelector(`[data-action="${action}"]`) as HTMLButtonElement | null
      expect(btn).not.toBeNull()
      expect(btn!.getAttribute('data-size')).toBe('medium')
      const svg = btn!.querySelector('svg')
      expect(svg?.getAttribute('width')).toBe('16')
      expect(svg?.getAttribute('height')).toBe('16')
      expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24')
      expect(svg?.getAttribute('stroke-width')).toBe('1.75')
    }

    // Toolbar globe matches host:globe optical outer radius (r=10 on 24x24 grid)
    const globeCircle = container.querySelector('[data-action="browser-instance-menu"] svg circle')
    expect(globeCircle?.getAttribute('r')).toBe('10')
  })

  it('does not auto-dial discoveredEndpointId passively on mount and calls startSession at most once on explicit connect', async () => {
    const startSession = vi.fn(async () => {
      throw new Error('CDP_APPROVAL_DECLINED')
    })
    const listProfiles = vi.fn(async (): Promise<BrowserProfilesResponse> => ({
      profiles: SAMPLE_PROFILES,
      lockedIds: [],
      canManagePlatform: true,
      canLaunchPrivileged: true,
      canManageProfiles: true,
      canComment: true,
      canInteract: true,
      meshAttached: false,
    }))
    const listMeshNodes = vi.fn(async () => [
      { nodeId: 'self', displayName: '本机', isSelf: true },
    ])
    const api = {
      listProfiles,
      listMeshNodes,
      listOpenWindows: vi.fn(async () => []),
      listSessions: vi.fn(async () => []),
      startSession,
    } as unknown as BrowserCdpApiClient

    const updatePane = vi.fn()
    const passiveContext: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-passive',
        type: 'browser-cdp',
        title: 'Google Chrome',
        params: { discoveredEndpointId: 'ep-chrome-144' },
        scope: 'conversation',
      },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    // 1. Passive persisted tab without explicitConnect MUST NOT dial DevToolsActivePort on mount.
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, { context: passiveContext, apiClient: api, disableWebSocket: true }),
      )
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(startSession).toHaveBeenCalledTimes(0)

    // 2. Explicit launcher click (explicitConnect: true) dials EXACTLY ONCE even across async profile/node re-renders,
    //    and clears discoveredEndpointId/explicitConnect on failure without looping.
    const explicitContext: ConversationPaneRenderContext = {
      ...passiveContext,
      pane: {
        ...passiveContext.pane,
        paneId: 'pane-explicit',
        params: { discoveredEndpointId: 'ep-chrome-144', explicitConnect: true },
      },
    }
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'explicit',
          context: explicitContext,
          apiClient: api,
          disableWebSocket: true,
        }),
      )
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(startSession).toHaveBeenCalledWith({ discoveredEndpointId: 'ep-chrome-144', forceRetry: true })
    expect(updatePane).toHaveBeenCalledWith({ params: {} })
  })
})

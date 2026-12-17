// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type {
  BrowserInspectResult,
  ConversationPaneProvider,
  ConversationPaneRenderContext,
  ConversationPaneReviewComment,
  PublicBrowserProfile,
} from '../src/types.js'
import {
  apply as applyBrowserCdpUiPlugin,
  BROWSER_CDP_SETTINGS_PAGE_ID,
  BROWSER_CDP_SETTINGS_ROUTE_PATH,
  type BrowserCdpApiClient,
  BrowserCdpPane,
  BrowserProfilesPage,
  type BrowserProfilesResponse,
  inject as browserCdpUiInject,
  name as browserCdpUiName,
  registerBrowserCdpPaneProvider,
} from '../src/ui/index.js'

function setupDom() {
  document.body.innerHTML = '<div id="root"></div>'
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  return {
    container: document.getElementById('root')!,
    cleanup() {
      document.body.innerHTML = ''
    },
  }
}

function createMockApiClient(overrides: Partial<BrowserCdpApiClient> = {}): BrowserCdpApiClient {
  const sampleProfiles: PublicBrowserProfile[] = [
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
      accountLabel: '工作账号',
      launchConfig: {
        headless: false,
        windowSize: { width: 1280, height: 800 },
        runAsUser: 'sandbox-qa',
      },
      meshAccessLevel: 'interact',
      layer: 'platform',
      locked: false,
      overridden: false,
    },
  ]

  const profilesResponse: BrowserProfilesResponse = {
    profiles: sampleProfiles,
    lockedIds: [],
    canManagePlatform: true,
    canLaunchPrivileged: true,
    canManageProfiles: true,
    canComment: true,
    canInteract: true,
    meshAttached: true,
    localNodeId: 'node-mac-1',
  }

  return {
    listProfiles: vi.fn(async () => profilesResponse),
    listMeshNodes: vi.fn(async () => [
      { nodeId: 'node-mac-1', displayName: 'MacBook Pro', isSelf: true, health: 'healthy' as const },
      { nodeId: 'node-n37', displayName: 'n37-051-228', isSelf: false, health: 'healthy' as const },
    ]),
    saveProfile: vi.fn(async input => ({
      profile: {
        ...sampleProfiles[1]!,
        id: input.id,
        name: input.profile.name ?? input.id,
      },
    })),
    deleteProfile: vi.fn(async () => {}),
    setProfileLock: vi.fn(async () => {}),
    discoverLocal: vi.fn(async () => [
      {
        id: 'cdp-1',
        browserName: 'Google Chrome',
        browserVersion: 'Chrome/136',
        source: 'devtools-active-port' as const,
        label: 'Google Chrome · Chrome/136',
        targetCount: 3,
        discoveredAt: new Date().toISOString(),
      },
    ]),
    listSessions: vi.fn(async () => []),
    startSession: vi.fn(async () => ({
      sessionId: 'bs-ui-1',
      profileId: 'local-chrome-discover',
      profileName: '本机 Chrome 自动发现',
      mode: 'auto-discover' as const,
      status: 'connected' as const,
      activeTargetId: 't-1',
      activeUrl: 'https://cordisx.dev/app',
      activeTitle: 'CordisX App',
      targetNodeId: 'node-mac-1',
      meshDeviceId: 'browser:bs-ui-1',
      createdAt: new Date().toISOString(),
    })),
    stopSession: vi.fn(async () => {}),
    listTargets: vi.fn(async () => [
      { targetId: 't-1', type: 'page', title: 'CordisX App', url: 'https://cordisx.dev/app', active: true },
    ]),
    createTarget: vi.fn(async () => [
      { targetId: 't-1', type: 'page', title: 'CordisX App', url: 'https://cordisx.dev/app' },
      { targetId: 't-2', type: 'page', title: 'New Tab', url: 'about:blank', active: true },
    ]),
    activateTarget: vi.fn(async () => []),
    closeTarget: vi.fn(async () => []),
    navigate: vi.fn(async (_id, input) => ({ activeUrl: input.url ?? 'https://cordisx.dev/app' })),
    setViewport: vi.fn(async () => {}),
    getFavicon: vi.fn(async () => ({
      faviconDataUrl: 'data:image/png;base64,FAVICON_PNG',
      sourceUrl: 'https://cordisx.dev/app',
    })),
    inspectPoint: vi.fn(
      async (): Promise<BrowserInspectResult> => ({
        tagName: 'button',
        id: 'cta-save',
        className: 'primary-btn',
        selector: 'button#cta-save',
        textSnippet: '保存更改',
        box: { x: 100, y: 120, width: 120, height: 36 },
        keyStyles: { 'border-radius': '12px', color: '#ffffff' },
        sourceUrl: 'https://cordisx.dev/app',
      }),
    ),
    captureScreenshot: vi.fn(async () => ({
      format: 'png' as const,
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 136,
      height: 52,
    })),
    interact: vi.fn(async () => {}),
    buildStreamWsUrl: () => 'ws://127.0.0.1/api/browser-cdp/stream?sessionId=bs-ui-1',
    ...overrides,
  }
}

describe('BrowserCdpPane review workflow, conversation-pane/v1 registration & BrowserProfilesPage UI', () => {
  let domEnv: ReturnType<typeof setupDom>
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    domEnv = setupDom()
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(domEnv.container)
    delete globalThis.__CORDISX_CONVERSATION_PANE_REGISTRY_V1__
    delete globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__
    delete globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    domEnv.cleanup()
  })

  it('registers browser-cdp pane provider via cordisx.conversation-pane/v1 registry and startup queue fallback', () => {
    const disposeQueued = registerBrowserCdpPaneProvider()
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__?.some(p => p.type === 'browser-cdp')).toBe(true)
    const queued = globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__![0]!
    expect(queued.supportsRemoteNode).toBe(true)
    expect(queued.supportsReviewComments).toBe(true)
    disposeQueued()
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__).toHaveLength(0)

    const registered: ConversationPaneProvider[] = []
    globalThis.__CORDISX_CONVERSATION_PANE_REGISTRY_V1__ = {
      register: provider => {
        registered.push(provider)
        return () => {
          const i = registered.indexOf(provider)
          if (i >= 0) registered.splice(i, 1)
        }
      },
    }
    const disposeDirect = registerBrowserCdpPaneProvider()
    expect(registered).toHaveLength(1)
    expect(registered[0]?.type).toBe('browser-cdp')
    disposeDirect()
    expect(registered).toHaveLength(0)
  })

  it('runs end-to-end Review & Comment workflow (inspect -> native Chinese popover -> submitReviewComment) and Light Interact mode', async () => {
    const submitted: ConversationPaneReviewComment[] = []
    const api = createMockApiClient()
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-1',
        type: 'browser-cdp',
        title: '浏览器',
        params: {},
        scope: 'conversation',
      },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      closePane: vi.fn(),
      submitReviewComment: async payload => {
        submitted.push(payload)
      },
    }

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context,
          apiClient: api,
          disableWebSocket: true,
          initialSession: {
            sessionId: 'bs-ui-1',
            profileId: 'local-chrome-discover',
            profileName: '本机 Chrome 自动发现',
            mode: 'auto-discover',
            status: 'connected',
            activeTargetId: 't-1',
            activeUrl: 'https://cordisx.dev/app',
            activeTitle: 'CordisX App',
            targetNodeId: 'node-mac-1',
            createdAt: new Date().toISOString(),
          },
          initialTargets: [
            { targetId: 't-1', type: 'page', title: 'CordisX App', url: 'https://cordisx.dev/app', active: true },
          ],
        }),
      )
    })

    // Zero iframe, zero raw native <select>, and ZERO nested .cxb-tabstrip (each browser page is its own top-level Right Dock tab)
    expect(domEnv.container.querySelector('iframe')).toBeNull()
    expect(domEnv.container.querySelector('select')).toBeNull()
    expect(domEnv.container.querySelector('.cxb-tabstrip')).toBeNull()
    expect(domEnv.container.querySelector('canvas')).not.toBeNull()
    const toolbar = domEnv.container.querySelector('[data-single-row-toolbar="true"]')!
    expect(toolbar).not.toBeNull()
    // Bound page title & params sync automatically to the top-level Right Dock tab via updatePane
    expect(context.updatePane).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'CordisX App',
        targetNodeId: 'node-mac-1',
        params: expect.objectContaining({
          sessionId: 'bs-ui-1',
          profileId: 'local-chrome-discover',
          targetId: 't-1',
          url: 'https://cordisx.dev/app',
        }),
      }),
    )

    // Default mode is operate ('interact') with Annotate toggle OFF -> shows quick text bar
    const annotateToggle = domEnv.container.querySelector('[data-action="toggle-annotate-mode"]') as HTMLButtonElement
    expect(annotateToggle).not.toBeNull()
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('false')
    expect(domEnv.container.querySelector('[data-light-interact-bar="true"]')).not.toBeNull()

    // Open far-left [🌐●] menu on an opened webpage -> 3-row menu (Page interactive, Account & Device read-only)
    const connectionBtn = domEnv.container.querySelector('[data-action="browser-instance-menu"]') as HTMLButtonElement
    await act(async () => {
      connectionBtn.click()
    })
    const connectionPopover = document.body.querySelector('[data-browser-connection-popover="true"]')
    expect(connectionPopover).not.toBeNull()
    expect(connectionPopover?.querySelector('select')).toBeNull()
    expect(connectionPopover?.getAttribute('data-connection-readonly')).toBe('true')
    const rows = [...(connectionPopover?.querySelectorAll('[data-menu-row]') ?? [])]
    expect(rows.map(r => r.getAttribute('data-menu-row'))).toEqual(['page', 'account', 'device'])
    expect(rows[0]?.getAttribute('data-readonly')).toBe('false')
    expect(rows[1]?.getAttribute('data-readonly')).toBe('true')
    expect(rows[2]?.getAttribute('data-readonly')).toBe('true')
    expect(connectionPopover?.querySelector('[data-action="discover-local"]')).toBeNull()
    expect(connectionPopover?.querySelector('[data-action="disconnect-session"]')).toBeNull()
    await act(async () => {
      ;(rows[1] as HTMLButtonElement).click()
    })
    // Clicking read-only Account row does NOT open cascading submenu
    expect(document.body.querySelector('[data-browser-account-submenu="true"]')).toBeNull()
    // Clicking Page row ALWAYS opens cascading Pages submenu with 新建页面 + 管理页面
    await act(async () => {
      ;(rows[0] as HTMLButtonElement).click()
    })
    const pageSubmenu = document.body.querySelector('[data-browser-page-submenu="true"]')
    expect(pageSubmenu).not.toBeNull()
    expect(pageSubmenu?.querySelector('[data-action="menu-new-page"]')).not.toBeNull()
    expect(pageSubmenu?.querySelector('[data-action="open-manage-pages"]')).not.toBeNull()
    await act(async () => {
      connectionBtn.click()
    })

    // Open far-right Chrome-style vertical menu -> ultra-clean menu (#1650):
    // Copy URL, Open External, History ▸, Zoom (−) 100% (+) | ⛶, Fit Pane Switch, single Settings item
    // NO "新建标签页", NO "显示操作效果" toggle, NO 3 redundant "更多设置" links!
    const settingsBtn = domEnv.container.querySelector('[data-action="browser-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      settingsBtn.click()
    })
    const settingsPopover = document.body.querySelector('[data-browser-settings-popover="true"]')
    expect(settingsPopover).not.toBeNull()
    expect(settingsPopover?.querySelector('select')).toBeNull()
    expect(settingsPopover?.querySelector('[data-action="menu-new-tab"]')).toBeNull()
    expect(settingsPopover?.querySelector('[data-action="toggle-action-overlay"]')).toBeNull()
    expect(settingsPopover?.querySelector('[data-action="open-nodes-settings"]')).toBeNull()
    expect(settingsPopover?.querySelector('[data-action="open-observability-settings"]')).toBeNull()
    expect(settingsPopover?.querySelector('[data-action="menu-copy-url"]')).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-action="menu-open-external"]')).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-action="menu-history-trigger"]')).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-browser-zoom-row="true"]')).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-action="open-browser-settings"]')).not.toBeNull()
    const viewportSwitch = settingsPopover?.querySelector('[data-action="toggle-viewport-mode"]') as HTMLButtonElement
    expect(viewportSwitch.getAttribute('role')).toBe('switch')
    expect(viewportSwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      viewportSwitch.click()
    })
    expect(viewportSwitch.getAttribute('aria-checked')).toBe('false')
    expect(api.setViewport).toHaveBeenCalledWith('bs-ui-1', expect.objectContaining({ mode: 'native' }))
    await act(async () => {
      viewportSwitch.click()
    })
    expect(viewportSwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      settingsBtn.click()
    })

    // Toggle Annotate mode ON -> enters Review & Comment mode
    await act(async () => {
      annotateToggle.click()
    })
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('true')
    expect(domEnv.container.querySelector('[data-light-interact-bar="true"]')).toBeNull()

    // Click viewport in Review mode -> opens local native comment popover with inspected selector
    const stage = domEnv.container.querySelector('[data-browser-viewport="true"]') as HTMLElement
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 110, clientY: 130 }))
    })
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 110, clientY: 130 }))
    })

    const popover = domEnv.container.querySelector('[data-browser-comment-popover="true"]')
    expect(popover).not.toBeNull()
    expect(popover?.textContent).toContain('button#cta-save')
    expect(popover?.textContent).toContain('保存更改')

    // Type Chinese review comment & click "插入左侧草稿"
    const textarea = popover!.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '请把按钮圆角统一改成 8px')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const draftBtn = popover!.querySelector('[data-submit-mode="draft"]') as HTMLButtonElement
    await act(async () => {
      draftBtn.click()
    })

    expect(submitted).toHaveLength(1)
    // Fallback server screenshot omits `box`/`clip` so active `Page.startScreencast` is never warped
    expect(api.captureScreenshot).toHaveBeenCalledWith('bs-ui-1', { targetId: 't-1' })
    // No duplicate success toast inside BrowserCdpPane (plugin-conversations shows the confirmation toast)
    expect(domEnv.container.querySelector('.cxb-toast')).toBeNull()
    expect(submitted[0]).toMatchObject({
      paneType: 'browser-cdp',
      selector: 'button#cta-save',
      domSnippet: '保存更改',
      sourceUrl: 'https://cordisx.dev/app',
      screenshotDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      comment: '请把按钮圆角统一改成 8px',
      mode: 'draft',
    })

    // Toggle Annotate mode OFF -> returns to Operate mode and shows quick text bar
    await act(async () => {
      annotateToggle.click()
    })
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('false')
    const quickBar = domEnv.container.querySelector('[data-light-interact-bar="true"]')
    expect(quickBar).not.toBeNull()
  })

  it('opens a new top-level Right Dock tab via command bus, creates a fresh target on createNewTarget mount, and switches active page from Connection popover', async () => {
    const dispatched: unknown[] = []
    globalThis.__CORDISX_PANE_COMMAND_BUS_V1__ = {
      dispatch: cmd => {
        dispatched.push(cmd)
      },
    }
    const existingSession = {
      sessionId: 'bs-shared-1',
      profileId: 'local-chrome-discover',
      profileName: '本机 Chrome 自动发现',
      mode: 'auto-discover' as const,
      status: 'connected' as const,
      activeTargetId: 't-1',
      activeUrl: 'https://github.com/cordisx/cordisx',
      activeTitle: 'GitHub - cordisx/cordisx',
      targetNodeId: 'node-mac-1',
      createdAt: new Date().toISOString(),
    }
    const api = createMockApiClient({
      listSessions: vi.fn(async () => [existingSession]),
      createTarget: vi.fn(async () => [
        { targetId: 't-1', type: 'page', title: 'GitHub - cordisx/cordisx', url: 'https://github.com/cordisx/cordisx' },
        { targetId: 't-2', type: 'page', title: 'MDN Web Docs', url: 'https://developer.mozilla.org/', active: true },
      ]),
      activateTarget: vi.fn(async () => [
        {
          targetId: 't-1',
          type: 'page',
          title: 'GitHub - cordisx/cordisx',
          url: 'https://github.com/cordisx/cordisx',
          active: true,
        },
        { targetId: 't-2', type: 'page', title: 'MDN Web Docs', url: 'https://developer.mozilla.org/' },
      ]),
    })
    const updatePane = vi.fn()
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-new-tab',
        type: 'browser-cdp',
        title: '新标签页',
        targetNodeId: 'node-mac-1',
        params: {
          sessionId: 'bs-shared-1',
          profileId: 'local-chrome-discover',
          createNewTarget: true,
        },
        scope: 'conversation',
      },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(React.createElement(BrowserCdpPane, { context, apiClient: api, disableWebSocket: true }))
    })
    await act(async () => {
      await Promise.resolve()
    })

    // 1. Mount with createNewTarget: true attaches to session, opens fresh CDP target, clears createNewTarget, and binds targetId + title
    expect(api.createTarget).toHaveBeenCalledWith('bs-shared-1', 'about:blank')
    expect(updatePane).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'MDN Web Docs',
        params: expect.objectContaining({
          sessionId: 'bs-shared-1',
          targetId: 't-2',
          url: 'https://developer.mozilla.org/',
        }),
      }),
    )
    const lastPatch = updatePane.mock.calls.at(-1)?.[0] as { params?: Record<string, unknown> }
    expect(lastPatch?.params?.createNewTarget).toBeUndefined()

    // 1.5. On an ALREADY-BOUND page, clicking far-left [🌐●] -> 页面 MUST stay switchable (NOT locked)
    //      and clicking another page switches the current pane cleanly via activateTarget + updatePane
    const boundConnBtn = domEnv.container.querySelector('[data-action="browser-instance-menu"]') as HTMLButtonElement
    await act(async () => {
      boundConnBtn.click()
    })
    const boundPageRow = document.body.querySelector('[data-menu-row="page"]') as HTMLButtonElement
    expect(boundPageRow.getAttribute('data-readonly')).toBe('false')
    await act(async () => {
      boundPageRow.click()
    })
    const boundPageSubmenu = document.body.querySelector('[data-browser-page-submenu="true"]') as HTMLElement
    expect(boundPageSubmenu).not.toBeNull()
    const switchToGitHub = boundPageSubmenu.querySelector('[data-page-option="bs-shared-1:t-1"]') as HTMLButtonElement
    expect(switchToGitHub).not.toBeNull()
    await act(async () => {
      switchToGitHub.click()
      await Promise.resolve()
    })
    expect(api.activateTarget).toHaveBeenCalledWith('bs-shared-1', 't-1')
    expect(updatePane).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'GitHub - cordisx/cordisx',
        params: expect.objectContaining({
          sessionId: 'bs-shared-1',
          targetId: 't-1',
          url: 'https://github.com/cordisx/cordisx',
        }),
      }),
    )

    // 2. Clicking [⋮] -> 历史记录 ▸ -> 全部历史记录 dispatches a top-level Right Dock open command for view: 'history'
    const menuBtn = domEnv.container.querySelector('[data-action="browser-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      menuBtn.click()
    })
    expect(document.body.querySelector('[data-action="menu-new-tab"]')).toBeNull()
    const historyTrigger = document.body.querySelector('[data-action="menu-history-trigger"]') as HTMLButtonElement
    expect(historyTrigger).not.toBeNull()
    await act(async () => {
      historyTrigger.click()
    })
    const allHistoryBtn = document.body.querySelector('[data-action="open-all-history"]') as HTMLButtonElement
    expect(allHistoryBtn).not.toBeNull()
    await act(async () => {
      allHistoryBtn.click()
    })
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).toMatchObject({
      action: 'open',
      type: 'browser-cdp',
      params: { view: 'history' },
    })

    // 3. On a blank/unopened tab, far-left [🌐●] opens cascading Page, Account & Device submenus with separate 管理页面 / 管理账号 / 管理设备
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'blank-tab',
          context: { ...context, pane: { ...context.pane, paneId: 'pane-blank', params: {} } },
          apiClient: api,
          disableWebSocket: true,
        }),
      )
    })
    await act(async () => {
      await Promise.resolve()
    })
    const connBtn = domEnv.container.querySelector('[data-action="browser-instance-menu"]') as HTMLButtonElement
    await act(async () => {
      connBtn.click()
    })
    const accountRow = document.body.querySelector('[data-menu-row="account"]') as HTMLButtonElement
    expect(accountRow.getAttribute('data-readonly')).toBe('false')
    await act(async () => {
      accountRow.click()
    })
    const accountSubmenu = document.body.querySelector('[data-browser-account-submenu="true"]')
    expect(accountSubmenu).not.toBeNull()
    const manageBtn = accountSubmenu?.querySelector('[data-action="open-manage-accounts"]') as HTMLButtonElement
    expect(manageBtn).not.toBeNull()
    await act(async () => {
      manageBtn.click()
    })
    expect(dispatched.at(-1)).toMatchObject({
      action: 'open',
      type: 'browser-cdp',
      params: { view: 'manage-accounts', supportsDetachHide: false },
      dedupeKey: 'browser-cdp:manage-accounts',
      reuseExisting: true,
    })
  })

  it('crops review comment screenshots directly from the live painted screencast canvas without calling CDP captureScreenshot', async () => {
    const submitted: ConversationPaneReviewComment[] = []
    const api = createMockApiClient()
    const drawImage = vi.fn()
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D)
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/png;base64,CROPPED_CANVAS_PNG')
    const OriginalImage = globalThis.Image
    class MockLoadedImage {
      naturalWidth = 1280
      naturalHeight = 800
      onload: (() => void) | null = null
      set src(_value: string) {
        this.onload?.()
      }
    }
    ;(globalThis as unknown as { Image: typeof Image }).Image = MockLoadedImage as unknown as typeof Image

    try {
      const context: ConversationPaneRenderContext = {
        pane: {
          paneId: 'pane-canvas-1',
          type: 'browser-cdp',
          title: '浏览器',
          params: {},
          scope: 'conversation',
        },
        activeConversationId: 'conv-1',
        locale: 'zh-CN',
        updatePane: vi.fn(),
        closePane: vi.fn(),
        submitReviewComment: async payload => {
          submitted.push(payload)
        },
      }

      await act(async () => {
        root.render(
          React.createElement(BrowserCdpPane, {
            context,
            apiClient: api,
            disableWebSocket: true,
            initialFrameDataUrl: 'data:image/jpeg;base64,LIVE_FRAME',
            initialCommentDraft: {
              box: { x: 100, y: 120, width: 120, height: 36 },
            },
            initialSession: {
              sessionId: 'bs-ui-2',
              profileId: 'local-chrome-discover',
              profileName: '本机 Chrome 自动发现',
              mode: 'auto-discover',
              status: 'connected',
              activeTargetId: 't-1',
              activeUrl: 'https://cordisx.dev/app',
              activeTitle: 'CordisX App',
              targetNodeId: 'node-mac-1',
              createdAt: new Date().toISOString(),
            },
          }),
        )
      })

      const popover = domEnv.container.querySelector('[data-browser-comment-popover="true"]')!
      const textarea = popover.querySelector('textarea') as HTMLTextAreaElement
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(textarea, '从画布直接裁切区域截图')
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const draftBtn = popover.querySelector('[data-submit-mode="draft"]') as HTMLButtonElement
      await act(async () => {
        draftBtn.click()
      })

      expect(api.captureScreenshot).not.toHaveBeenCalled()
      expect(drawImage).toHaveBeenCalled()
      expect(submitted).toHaveLength(1)
      expect(submitted[0]?.screenshotDataUrl).toBe('data:image/png;base64,CROPPED_CANVAS_PNG')
      expect(domEnv.container.querySelector('.cxb-toast')).toBeNull()
    } finally {
      ;(globalThis as unknown as { Image: typeof Image }).Image = OriginalImage
      getContextSpy.mockRestore()
      toDataUrlSpy.mockRestore()
    }
  })

  it('renders BrowserProfilesPage unified entity-list and secondary detail page with admin-only LayeredScopeSwitch', async () => {
    const api = createMockApiClient()
    const initialData = await api.listProfiles()

    await act(async () => {
      root.render(
        React.createElement(BrowserProfilesPage, {
          locale: 'zh-CN',
          apiClient: api,
          initialData,
        }),
      )
    })

    // Unified Host FilterToolbar at top (ZERO redundant .cxb-settings-toggle-card, ZERO manual refresh button)
    expect(domEnv.container.querySelector('.cxb-settings-toggle-card')).toBeNull()
    expect(domEnv.container.querySelector('.cxr-ui-filter-toolbar')).not.toBeNull()
    const autoDiscoverSwitch = domEnv.container.querySelector(
      '[data-action="toggle-auto-discover-setting"]',
    ) as HTMLButtonElement
    expect(autoDiscoverSwitch).not.toBeNull()
    expect(autoDiscoverSwitch.getAttribute('role')).toBe('switch')
    expect(domEnv.container.querySelector('[data-action="create-profile"]')).not.toBeNull()
    expect(domEnv.container.textContent).not.toContain('刷新')

    // Toggling inline Switch on local-chrome-discover row saves immediately without opening detail sub-page
    await act(async () => {
      autoDiscoverSwitch.click()
    })
    expect(api.saveProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'local-chrome-discover',
        profile: expect.objectContaining({ enabled: false }),
      }),
    )
    expect(domEnv.container.querySelector('[data-browser-profile-detail="true"]')).toBeNull()

    // Open detail sub-page for managed-qa profile -> includes 窗口尺寸模式 (viewportMode) & 无痕模式 (incognito)
    const row = domEnv.container.querySelector('[data-profile-row="managed-qa"]') as HTMLElement
    await act(async () => {
      row.click()
    })

    const detail = domEnv.container.querySelector('[data-browser-profile-detail="true"]')
    expect(detail).not.toBeNull()
    expect(detail?.querySelector('[data-schema-field="viewportMode"]')).not.toBeNull()
    expect(detail?.querySelector('[data-schema-field="incognito"]')).not.toBeNull()
    // Zero redundant <h3> on single-form page
    expect(detail?.querySelector('h3')).toBeNull()
    // Admin sees LayeredScopeSwitch (个人偏好 | 平台默认)
    expect(detail?.querySelector('[data-layered-scope-switch="true"]')).not.toBeNull()
    // Managed-launch conditional fields visible (runAsUser, headless) while manual-cdp cdpUrl hidden
    expect(detail?.querySelector('[data-schema-field="runAsUser"]')).not.toBeNull()
    expect(detail?.querySelector('[data-schema-field="cdpUrl"]')).toBeNull()

    // Non-admin view hides LayeredScopeSwitch completely and disables privileged runAsUser input
    const nonAdminData: BrowserProfilesResponse = {
      ...initialData,
      canManagePlatform: false,
      canLaunchPrivileged: false,
    }
    await act(async () => {
      root.render(
        React.createElement(
          SWRConfig,
          { value: { provider: () => new Map() } },
          React.createElement(BrowserProfilesPage, {
            key: 'non-admin',
            locale: 'zh-CN',
            apiClient: createMockApiClient({ listProfiles: vi.fn(async () => nonAdminData) }),
            initialData: nonAdminData,
          }),
        ),
      )
    })
    const nonAdminRow = domEnv.container.querySelector('[data-profile-row="managed-qa"]') as HTMLElement
    await act(async () => {
      nonAdminRow.click()
    })
    const detailNonAdmin = domEnv.container.querySelector('[data-browser-profile-detail="true"]')
    expect(detailNonAdmin?.querySelector('[data-layered-scope-switch="true"]')).toBeNull()
    const runAsInput = detailNonAdmin?.querySelector('[data-schema-field="runAsUser"] input') as HTMLInputElement
    expect(runAsInput?.disabled).toBe(true)
  })

  it('activates cleanly via Web Manager plugin entry (apply) registering BrowserCdpPane + 浏览器配置 Settings page', async () => {
    expect(browserCdpUiName).toBe('browser-cdp')
    expect(browserCdpUiInject).toEqual(['slots', 'pages', 'routes'])

    const registeredPages: Array<{
      metadata: Readonly<Record<string, unknown>>
      mount: (ctx: { container: HTMLElement; signal?: AbortSignal; localization?: { locale?: string } }) => unknown
    }> = []
    const registeredRoutes: Array<Readonly<Record<string, unknown>>> = []
    const registeredSlots: Array<{
      options: Readonly<Record<string, unknown>>
      contribution: Readonly<Record<string, unknown>>
    }> = []
    const effectCleanups: Array<() => void> = []

    const api = createMockApiClient()
    const dispose = applyBrowserCdpUiPlugin(
      {
        effect: cb => {
          const cleanup = cb()
          if (typeof cleanup === 'function') effectCleanups.push(cleanup)
        },
        pages: {
          register: (metadata, mount) => {
            const entry = { metadata, mount }
            registeredPages.push(entry)
            return () => {
              const i = registeredPages.indexOf(entry)
              if (i >= 0) registeredPages.splice(i, 1)
            }
          },
        },
        routes: {
          register: definition => {
            registeredRoutes.push(definition)
            return () => {
              const i = registeredRoutes.indexOf(definition)
              if (i >= 0) registeredRoutes.splice(i, 1)
            }
          },
        },
        slots: {
          register: (options, contribution) => {
            const entry = { options, contribution }
            registeredSlots.push(entry)
            return () => {
              const i = registeredSlots.indexOf(entry)
              if (i >= 0) registeredSlots.splice(i, 1)
            }
          },
        },
      },
      { apiClient: api, createRoot },
    )

    // 1. Conversation pane registered into cordisx.conversation-pane/v1 queue
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__?.some(p => p.type === 'browser-cdp')).toBe(true)

    // 2. 浏览器配置 Settings page + route + Connections navigation item registered cleanly
    expect(registeredPages).toHaveLength(1)
    expect(registeredPages[0]?.metadata.id).toBe(BROWSER_CDP_SETTINGS_PAGE_ID)
    expect((registeredPages[0]?.metadata.title as { fallback?: string })?.fallback).toBe('浏览器配置')
    expect(registeredRoutes).toHaveLength(1)
    expect(registeredRoutes[0]?.path).toBe(BROWSER_CDP_SETTINGS_ROUTE_PATH)
    expect(registeredRoutes[0]?.outlet).toBe('manager.content')
    expect(registeredSlots).toHaveLength(1)
    expect(registeredSlots[0]?.options.name).toBe('manager.settings.navigation-items')
    expect(registeredSlots[0]?.contribution).toEqual({
      route: { id: BROWSER_CDP_SETTINGS_PAGE_ID },
      placement: 'settings',
      settingsGroup: 'connections',
    })

    // 3. Mounting the registered page renders BrowserProfilesPage inside the Web Manager seat
    const seat = document.createElement('div')
    document.body.appendChild(seat)
    const abortController = new AbortController()
    let unmountPage: unknown
    await act(async () => {
      unmountPage = registeredPages[0]!.mount({
        container: seat,
        signal: abortController.signal,
        localization: { locale: 'zh-CN' },
      })
      await Promise.resolve()
    })
    expect(seat.querySelector('[data-action="create-profile"]')).not.toBeNull()
    await act(async () => {
      abortController.abort()
      if (typeof unmountPage === 'function') unmountPage()
    })
    seat.remove()

    // 4. Reversible disposal removes all registrations cleanly
    expect(effectCleanups).toHaveLength(1)
    dispose()
    expect(registeredPages).toHaveLength(0)
    expect(registeredRoutes).toHaveLength(0)
    expect(registeredSlots).toHaveLength(0)
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__).toHaveLength(0)
  })
})

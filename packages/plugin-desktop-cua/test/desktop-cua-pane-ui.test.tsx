// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { DesktopCuaPaneClient } from '../src/cua-pane-client.js'
import type {
  ConversationPaneProvider,
  ConversationPaneRenderContext,
  ConversationPaneReviewComment,
  CuaAxNode,
  CuaMeshNodeSummary,
  CuaWindowInfo,
  CuaWindowSnapshot,
  PaneActivityEventPayload,
} from '../src/types.js'
import { DesktopCuaEmptyState } from '../src/ui/DesktopCuaEmptyState.js'
import {
  apply as applyDesktopCuaPlugin,
  DESKTOP_CUA_PANE_TYPE,
  DesktopCuaPane,
  DesktopCuaToolbar,
  inject as desktopCuaInject,
  name as desktopCuaName,
  registerDesktopCuaPaneProvider,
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

const SAMPLE_AX_NODES: readonly CuaAxNode[] = [
  {
    elementIndex: 1,
    role: 'AXGroup',
    title: 'HeaderBar',
    bounds: { x: 0, y: 0, width: 720, height: 56 },
    normalizedBounds: { x: 0, y: 0, width: 720, height: 56 },
    depth: 1,
  },
  {
    elementIndex: 14,
    role: 'AXButton',
    title: '提交审核',
    value: 'Submit',
    bounds: { x: 540, y: 12, width: 120, height: 32 },
    normalizedBounds: { x: 540, y: 12, width: 120, height: 32 },
    depth: 3,
    parentIndex: 1,
  },
]

const SAMPLE_SNAPSHOT: CuaWindowSnapshot = {
  pid: 844,
  windowId: 10725,
  screenshotDataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  screenshotWidth: 720,
  screenshotHeight: 480,
  scaleFactor: 1,
  windowBounds: { x: 0, y: 0, width: 720, height: 480 },
  nodes: SAMPLE_AX_NODES,
  capturedAtMs: 1_700_000_000_000,
}

const SAMPLE_WINDOWS: readonly CuaWindowInfo[] = [
  {
    windowId: 10725,
    pid: 844,
    appName: 'Feishu',
    title: '架构评审文档',
    bounds: { x: 0, y: 0, width: 720, height: 480 },
    isOnScreen: true,
  },
  {
    windowId: 20800,
    pid: 912,
    appName: 'Xcode',
    title: 'CordisX.xcodeproj',
    bounds: { x: 0, y: 0, width: 720, height: 480 },
    isOnScreen: true,
  },
]

function createMockClient(
  nodes: readonly CuaMeshNodeSummary[],
  activities: PaneActivityEventPayload[],
): DesktopCuaPaneClient {
  return {
    listMeshCuaNodes: vi.fn(async () => nodes),
    listApps: vi.fn(async () => []),
    listWindows: vi.fn(async () => SAMPLE_WINDOWS),
    getWindowState: vi.fn(async () => SAMPLE_SNAPSHOT),
    screenshot: vi.fn(async () => SAMPLE_SNAPSHOT.screenshotDataUrl),
    click: vi.fn(async () => ({ ok: true })),
    doubleClick: vi.fn(async () => ({ ok: true })),
    scroll: vi.fn(async () => ({ ok: true })),
    typeText: vi.fn(async () => ({ ok: true })),
    pressKey: vi.fn(async () => ({ ok: true })),
    reportActivityEvent: vi.fn(event => {
      activities.push(event)
    }),
  }
}

describe('DesktopCuaPane UI, conversation-pane/v1 registration & fail-closed gating', () => {
  let domEnv: ReturnType<typeof setupDom>
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    domEnv = setupDom()
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(domEnv.container)
    delete globalThis.__CORDISX_CONVERSATION_PANE_REGISTRY_V1__
    delete globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,Y3JvcHBlZC1wbmc=')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    domEnv.cleanup()
  })

  it('registers desktop-cua pane via cordisx.conversation-pane/v1 registry, startup queue, and reversible apply(ctx)', () => {
    expect(desktopCuaName).toBe('desktop-cua')
    expect(desktopCuaInject).toEqual([])

    // Queue fallback when Conversations loads later
    const disposeQueued = registerDesktopCuaPaneProvider()
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__?.some(p => p.type === DESKTOP_CUA_PANE_TYPE)).toBe(true)
    const provider = globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__![0]!
    expect(provider.title).toBe('桌面应用')
    expect(provider.supportsRemoteNode).toBe(true)
    expect(provider.supportsReviewComments).toBe(true)
    disposeQueued()
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__).toHaveLength(0)

    // Direct registry + reversible apply(ctx)
    const registered: ConversationPaneProvider[] = []
    const effectCleanups: Array<() => void> = []
    globalThis.__CORDISX_CONVERSATION_PANE_REGISTRY_V1__ = {
      register: item => {
        registered.push(item)
        return () => {
          const i = registered.indexOf(item)
          if (i >= 0) registered.splice(i, 1)
        }
      },
    }

    const disposePlugin = applyDesktopCuaPlugin({
      effect: cb => {
        const fn = cb()
        if (typeof fn === 'function') effectCleanups.push(fn)
      },
    })
    expect(registered).toHaveLength(1)
    expect(registered[0]?.type).toBe('desktop-cua')
    expect(effectCleanups).toHaveLength(1)
    disposePlugin()
    expect(registered).toHaveLength(0)
  })

  it('runs AX click review comment workflow, drag-region comment workflow, and disables 轻操作 for view-only nodes', async () => {
    const submitted: ConversationPaneReviewComment[] = []
    const activities: PaneActivityEventPayload[] = []
    const updatePane = vi.fn()
    const nodes: CuaMeshNodeSummary[] = [
      {
        nodeId: 'node-mac-studio',
        displayName: 'Studio Mac',
        isSelf: false,
        available: true,
        accessLevel: 'view-only',
      },
    ]
    const client = createMockClient(nodes, activities)
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-cua-1',
        type: 'desktop-cua',
        title: '桌面应用',
        targetNodeId: 'node-mac-studio',
        params: { appName: 'Feishu', windowTitle: '架构评审文档', mode: 'interact' },
        scope: 'conversation',
      },
      activeConversationId: 'conv-42',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: async payload => {
        submitted.push(payload)
      },
    }

    await act(async () => {
      root.render(
        React.createElement(DesktopCuaPane, {
          context,
          client,
          disablePolling: true,
          initialNodes: nodes,
          initialWindows: SAMPLE_WINDOWS,
          initialSnapshot: SAMPLE_SNAPSHOT,
        }),
      )
    })

    // Annotate defaults OFF (aria-pressed="false") even on view-only nodes, and stage clicks remain fail-closed
    const paneEl = domEnv.container.querySelector('[data-desktop-cua-pane="true"]') as HTMLElement
    expect(paneEl.getAttribute('data-desktop-cua-mode')).toBe('interact')
    expect(domEnv.container.querySelector('select')).toBeNull()
    expect(domEnv.container.querySelector('[data-single-row-toolbar="true"]')).not.toBeNull()
    const annotateToggle = domEnv.container.querySelector('[data-action="toggle-annotate-mode"]') as HTMLButtonElement
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('false')
    expect(annotateToggle.disabled).toBe(false)
    expect(domEnv.container.querySelector('[data-light-interact-bar="true"]')).toBeNull()

    // Zero manual refresh buttons in healthy connected state
    expect(domEnv.container.textContent).not.toContain('刷新')

    const stage = domEnv.container.querySelector('[data-desktop-cua-viewport="true"]') as HTMLElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 720,
      bottom: 480,
      width: 720,
      height: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // Clicking stage while Annotate is OFF on view-only node must NOT send remote click (fail-closed)
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 580, clientY: 26 }))
    })
    expect(client.click).not.toHaveBeenCalled()

    // Turn Annotate mode ON to inspect and comment on AX controls
    await act(async () => {
      annotateToggle.click()
    })
    expect(paneEl.getAttribute('data-desktop-cua-mode')).toBe('review')
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('true')

    // 1. Hover AX button (#14) -> renders highlight badge
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 580, clientY: 26 }))
    })
    const highlight = domEnv.container.querySelector('[data-ax-highlight="true"]')
    expect(highlight).not.toBeNull()
    expect(highlight?.textContent).toContain('AXButton')
    expect(highlight?.textContent).toContain('提交审核')
    expect(highlight?.textContent).toContain('#14')

    // 2. Click AX button (#14) -> opens native Chinese comment popover
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 580, clientY: 26 }))
    })
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 580, clientY: 26 }))
    })
    const popover = domEnv.container.querySelector('[data-desktop-comment-popover="true"]')
    expect(popover).not.toBeNull()
    expect(popover?.textContent).toContain('ax:14')

    const textarea = popover!.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '这个按钮间距偏小，建议增加 8px 留白')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const draftBtn = popover!.querySelector('[data-submit-mode="draft"]') as HTMLButtonElement
    await act(async () => {
      draftBtn.click()
    })

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      paneType: 'desktop-cua',
      paneTitle: 'Feishu · 架构评审文档',
      targetNodeId: 'node-mac-studio',
      targetLabel: 'AXButton "提交审核" (#14)',
      selector: 'ax:14',
      domSnippet: '<AXButton index="14" title="提交审核" value="Submit" />',
      bounds: { x: 540, y: 12, width: 120, height: 32 },
      comment: '这个按钮间距偏小，建议增加 8px 留白',
      mode: 'draft',
    })
    expect(submitted[0]?.screenshotDataUrl).toMatch(/^data:image\/png;base64,/u)
    expect(activities.some(e => e.action === 'review.comment' && e.selector === 'ax:14')).toBe(true)

    // 3. Drag custom region box -> opens region popover -> click "立即发送"
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }))
    })
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 260, clientY: 220 }))
    })
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 260, clientY: 220 }))
    })

    const regionPopover = domEnv.container.querySelector('[data-desktop-comment-popover="true"]')
    expect(regionPopover).not.toBeNull()
    expect(regionPopover?.textContent).toContain('框选区域')

    const regionTextarea = regionPopover!.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(regionTextarea, '左侧栏整体对齐需要调整')
      regionTextarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendBtn = regionPopover!.querySelector('[data-submit-mode="send"]') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })

    expect(submitted).toHaveLength(2)
    expect(submitted[1]).toMatchObject({
      paneType: 'desktop-cua',
      targetLabel: '桌面框选区域',
      bounds: { x: 100, y: 100, width: 160, height: 120 },
      comment: '左侧栏整体对齐需要调整',
      mode: 'send',
    })
    expect(submitted[1]?.selector).toBeUndefined()
  })

  it('supports light interaction mode, redacted type_text telemetry, and persists window/mode changes via updatePane', async () => {
    const activities: PaneActivityEventPayload[] = []
    const updatePane = vi.fn()
    const nodes: CuaMeshNodeSummary[] = [
      {
        nodeId: 'node-mac-local',
        displayName: 'MacBook Pro',
        isSelf: true,
        available: true,
        accessLevel: 'interact',
      },
    ]
    const client = createMockClient(nodes, activities)
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-cua-2',
        type: 'desktop-cua',
        title: '桌面应用',
        targetNodeId: 'node-mac-local',
        params: { appName: 'Feishu', windowTitle: '架构评审文档' },
        scope: 'conversation',
      },
      activeConversationId: 'conv-88',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        React.createElement(DesktopCuaPane, {
          context,
          client,
          disablePolling: true,
          initialNodes: nodes,
          initialWindows: SAMPLE_WINDOWS,
          initialSnapshot: SAMPLE_SNAPSHOT,
        }),
      )
    })

    // Default mode for interact-capable node is operate ('interact'), Annotate toggle OFF
    expect(domEnv.container.querySelector('select')).toBeNull()
    const annotateToggle = domEnv.container.querySelector('[data-action="toggle-annotate-mode"]') as HTMLButtonElement
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('false')
    expect(domEnv.container.querySelector('[data-light-interact-bar="true"]')).not.toBeNull()

    // Switch window to Xcode via cordisx/ui Select -> calls updatePane with persisted appName/windowTitle/windowId
    const windowTrigger = domEnv.container.querySelector(
      'button.cxr-ui-select-trigger[data-select-id="cua-window"]',
    ) as HTMLButtonElement
    await act(async () => {
      windowTrigger.click()
    })
    const xcodeOption = document.body.querySelector(
      'button.cxr-ui-select-option[data-option-value="912:20800"]',
    ) as HTMLButtonElement
    expect(xcodeOption).not.toBeNull()
    await act(async () => {
      xcodeOption.click()
    })
    expect(updatePane).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Xcode · CordisX.xcodeproj',
        targetNodeId: 'node-mac-local',
        params: expect.objectContaining({
          appName: 'Xcode',
          windowTitle: 'CordisX.xcodeproj',
          pid: 912,
          windowId: 20800,
        }),
      }),
    )

    // Toggle Annotate ON and back OFF -> persists mode changes cleanly
    await act(async () => {
      annotateToggle.click()
    })
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('true')
    expect(domEnv.container.querySelector('[data-light-interact-bar="true"]')).toBeNull()
    await act(async () => {
      annotateToggle.click()
    })
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('false')
    expect(domEnv.container.querySelector('[data-light-interact-bar="true"]')).not.toBeNull()
    expect(updatePane).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ mode: 'interact' }),
      }),
    )

    // Open far-left Connection popover -> verify cascading 2-level submenu (no <Select>, no top status badge)
    const nodeBtn = domEnv.container.querySelector('[data-action="cua-node-menu"]') as HTMLButtonElement
    await act(async () => {
      nodeBtn.click()
    })
    const nodePopover = document.body.querySelector('[data-cua-node-popover="true"]')
    expect(nodePopover).not.toBeNull()
    expect(nodePopover?.querySelector('select')).toBeNull()
    expect(nodePopover?.querySelector('.cxr-ui-select')).toBeNull()
    expect(nodePopover?.querySelector('[data-cua-access-badge]')).toBeNull()
    const nodeRow = nodePopover?.querySelector('[data-menu-row="node"]') as HTMLButtonElement
    expect(nodeRow).not.toBeNull()
    await act(async () => {
      nodeRow.click()
    })
    const nodeSubmenu = document.body.querySelector('[data-cua-node-submenu="true"]')
    expect(nodeSubmenu).not.toBeNull()
    expect(nodeSubmenu?.textContent).toContain('管理设备')
    expect(nodeSubmenu?.textContent).not.toContain('管理设备与账号')
    expect(nodeSubmenu?.querySelector('[data-node-option="node-mac-local"]')).not.toBeNull()
    expect(nodeSubmenu?.querySelectorAll('.cxc-browser-menu-divider')).toHaveLength(1)
    await act(async () => {
      nodeBtn.click()
    })

    // Open far-right Settings popover -> verify Action Overlay Switch & management links (no duplicate Node picker)
    const settingsBtn = domEnv.container.querySelector('[data-action="cua-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      settingsBtn.click()
    })
    const settingsPopover = document.body.querySelector('[data-cua-settings-popover="true"]')
    expect(settingsPopover).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-select-id="cua-node"]')).toBeNull()
    expect(settingsPopover?.querySelector('[data-action="toggle-action-overlay"]')?.getAttribute('role')).toBe('switch')
    expect(settingsPopover?.querySelector('[data-action="open-nodes-settings"]')).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-action="open-observability-settings"]')).not.toBeNull()
    await act(async () => {
      settingsBtn.click()
    })

    // Click stage in interact mode -> invokes background click
    const stage = domEnv.container.querySelector('[data-desktop-cua-viewport="true"]') as HTMLElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 720,
      bottom: 480,
      width: 720,
      height: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, detail: 1, clientX: 580, clientY: 26 }),
      )
    })
    expect(client.click).toHaveBeenCalledWith(
      'node-mac-local',
      { pid: 912, windowId: 20800, elementIndex: 14 },
      'interact',
      expect.any(Object),
    )

    // Type text via inline bar -> invokes typeText and redacts raw text in telemetry
    const input = domEnv.container.querySelector('[data-light-interact-bar="true"] input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'super-secret-value')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendTextBtn = domEnv.container.querySelector('[data-action="send-quick-text"]') as HTMLButtonElement
    await act(async () => {
      sendTextBtn.click()
    })
    expect(client.typeText).toHaveBeenCalledWith(
      'node-mac-local',
      { pid: 912, windowId: 20800, text: 'super-secret-value' },
      'interact',
      expect.any(Object),
    )
    const typeTelemetry = activities.find(e => e.action === 'interact.type_text')
    expect(typeTelemetry).toBeDefined()
    expect(JSON.stringify(typeTelemetry)).not.toContain('super-secret-value')

    // Press Enter key via quick button
    const enterBtn = domEnv.container.querySelector('[data-action="press-key-enter"]') as HTMLButtonElement
    await act(async () => {
      enterBtn.click()
    })
    expect(client.pressKey).toHaveBeenCalledWith(
      'node-mac-local',
      { pid: 912, windowId: 20800, key: 'Return' },
      'interact',
      expect.any(Object),
    )
  })

  it('renders clean centered unauthorized guidance without disabled toolbar select and keeps Annotate OFF', async () => {
    const onNavigate = vi.fn()
    const nodes: CuaMeshNodeSummary[] = [
      {
        nodeId: 'node-disabled',
        displayName: 'Remote Mac',
        isSelf: false,
        available: true,
        accessLevel: 'disabled',
      },
    ]
    const client = createMockClient(nodes, [])
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-cua-empty',
        type: 'desktop-cua',
        title: '桌面应用',
        params: {},
        scope: 'conversation',
      },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        React.createElement(DesktopCuaPane, {
          context,
          client,
          disablePolling: true,
          initialNodes: nodes,
          onNavigateToNodesSettings: onNavigate,
        }),
      )
    })

    // Toolbar must NOT render a stuck disabled Select ("等待节点授权…") and Annotate must default OFF & disabled
    expect(domEnv.container.querySelector('[data-select-id="cua-window"]')).toBeNull()
    expect(domEnv.container.textContent).not.toContain('等待节点授权')
    const annotateToggle = domEnv.container.querySelector('[data-action="toggle-annotate-mode"]') as HTMLButtonElement
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('false')
    expect(annotateToggle.disabled).toBe(true)

    const empty = domEnv.container.querySelector('[data-cua-empty-state="true"]')
    expect(empty).not.toBeNull()
    expect(empty?.textContent).toContain('前往节点设置')

    const settingsBtn = empty!.querySelector('[data-action="open-nodes-settings"]') as HTMLButtonElement
    expect(settingsBtn.getAttribute('data-href')).toBe('/manager/mesh/nodes/node-disabled')
    await act(async () => {
      settingsBtn.click()
    })
    expect(onNavigate).toHaveBeenCalledWith('/manager/mesh/nodes/node-disabled')

    // Clicking "重新检测" triggers node discovery retry
    const retryBtn = empty!.querySelector('[data-action="retry-discovery"]') as HTMLButtonElement
    expect(retryBtn).not.toBeNull()
    await act(async () => {
      retryBtn.click()
    })
    expect(client.listMeshCuaNodes).toHaveBeenCalledTimes(1)
  })

  it('aligns all DesktopCuaToolbar IconButtons to small (30px) matching compact Select with 24x24 stroke-width 1.75 icons and hides empty submenu divider', async () => {
    await act(async () => {
      root.render(
        React.createElement(DesktopCuaToolbar, {
          zh: true,
          nodes: [],
          windows: [],
          selectedWindowKey: '',
          mode: 'interact',
          canObserve: false,
          canInteract: false,
          showEffects: true,
          onNodeChange: vi.fn(),
          onWindowChange: vi.fn(),
          onModeChange: vi.fn(),
          onToggleEffects: vi.fn(),
        }),
      )
    })

    for (const action of ['cua-node-menu', 'toggle-annotate-mode', 'cua-settings-menu']) {
      const btn = domEnv.container.querySelector(`[data-action="${action}"]`) as HTMLButtonElement | null
      expect(btn).not.toBeNull()
      expect(btn!.getAttribute('data-size')).toBe('small')
      const svg = btn!.querySelector('svg')
      expect(svg?.getAttribute('width')).toBe('16')
      expect(svg?.getAttribute('height')).toBe('16')
      expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24')
      expect(svg?.getAttribute('stroke-width')).toBe('1.75')
    }

    // Open connection menu -> concise labels (窗口 / 设备) and ZERO dangling divider when nodes list is empty
    const menuBtn = domEnv.container.querySelector('[data-action="cua-node-menu"]') as HTMLButtonElement
    await act(async () => {
      menuBtn.click()
    })
    const popover = document.body.querySelector('[data-cua-node-popover="true"]')
    expect(popover).not.toBeNull()
    expect(popover?.querySelector('[data-menu-row="window"]')?.textContent).toBe('窗口')
    expect(popover?.querySelector('[data-menu-row="node"]')?.textContent).toBe('设备')
    const nodeRow = popover?.querySelector('[data-menu-row="node"]') as HTMLButtonElement
    await act(async () => {
      nodeRow.click()
    })
    const nodeSubmenu = document.body.querySelector('[data-cua-node-submenu="true"]')
    expect(nodeSubmenu).not.toBeNull()
    expect(nodeSubmenu?.textContent).toContain('管理设备')
    expect(nodeSubmenu?.querySelectorAll('.cxc-browser-menu-divider')).toHaveLength(0)
  })

  it('renders searchable window picker with SidebarSearchBar when authorized and no window is selected', async () => {
    const onSelectWindow = vi.fn()
    await act(async () => {
      root.render(
        React.createElement(DesktopCuaEmptyState, {
          zh: true,
          nodesLoaded: true,
          hasEnabledNode: true,
          canObserve: true,
          windows: SAMPLE_WINDOWS,
          selectedWindowKey: '',
          settingsHref: '/manager/mesh/nodes',
          onSelectWindow,
        }),
      )
    })

    const picker = domEnv.container.querySelector('[data-cua-window-picker="true"]')
    expect(picker).not.toBeNull()
    const searchInput = picker!.querySelector('input[type="search"], input[type="text"], input') as HTMLInputElement
    expect(searchInput).not.toBeNull()
    expect(picker!.querySelectorAll('[data-window-card]')).toHaveLength(2)

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, 'Xcode')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(picker!.querySelectorAll('[data-window-card]')).toHaveLength(1)

    const xcodeCard = picker!.querySelector('[data-window-card="912:20800"]') as HTMLButtonElement
    expect(xcodeCard).not.toBeNull()
    await act(async () => {
      xcodeCard.click()
    })
    expect(onSelectWindow).toHaveBeenCalledWith('912:20800')
  })

  it('supports selecting and clicking a full-desktop Display target with scope=desktop', async () => {
    const activities: PaneActivityEventPayload[] = []
    const updatePane = vi.fn()
    const nodes: CuaMeshNodeSummary[] = [
      {
        nodeId: 'node-mac-local',
        displayName: 'MacBook Pro',
        isSelf: true,
        available: true,
        accessLevel: 'interact',
      },
    ]
    const displays = [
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
    const client = createMockClient(nodes, activities)
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-cua-display',
        type: 'desktop-cua',
        title: '主显示器',
        targetNodeId: 'node-mac-local',
        params: { targetKind: 'display', displayId: '2' },
        scope: 'conversation',
      },
      activeConversationId: 'conv-disp',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        React.createElement(DesktopCuaPane, {
          context,
          client,
          disablePolling: true,
          initialNodes: nodes,
          initialDisplays: displays,
          initialWindows: SAMPLE_WINDOWS,
          initialSnapshot: { ...SAMPLE_SNAPSHOT, pid: 0, windowId: 0, nodes: [] },
        }),
      )
    })

    const stage = domEnv.container.querySelector('[data-desktop-cua-viewport="true"]') as HTMLElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 720,
      bottom: 480,
      width: 720,
      height: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, detail: 1, clientX: 300, clientY: 200 }),
      )
    })
    expect(client.click).toHaveBeenCalledWith(
      'node-mac-local',
      { scope: 'desktop', x: 300, y: 200 },
      'interact',
      expect.any(Object),
    )
  })
})

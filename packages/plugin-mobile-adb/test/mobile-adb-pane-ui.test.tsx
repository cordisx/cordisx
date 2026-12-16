// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { MobileAdbClient } from '../src/mobile-adb-client.js'
import type {
  AdbDeviceDescriptor,
  AdbDeviceSnapshot,
  AdbMeshNodeSummary,
  AdbUiNode,
  ConversationPaneProvider,
  ConversationPaneRenderContext,
  ConversationPaneReviewComment,
  MobileVisualActionEffect,
  PaneActivityEventPayload,
} from '../src/types.js'
import {
  apply as applyMobileAdbPlugin,
  inject as mobileAdbInject,
  MOBILE_ADB_PANE_TYPE,
  MobileAdbPane,
  name as mobileAdbName,
  registerMobileAdbPaneProvider,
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

const SAMPLE_UI_NODES: readonly AdbUiNode[] = [
  {
    index: 0,
    className: 'android.widget.FrameLayout',
    resourceId: 'android:id/content',
    text: '',
    contentDesc: '',
    packageName: 'com.cordisx.shop',
    clickable: false,
    enabled: true,
    focused: false,
    selected: false,
    scrollable: false,
    checkable: false,
    checked: false,
    bounds: { x: 0, y: 0, width: 1080, height: 2400 },
    depth: 0,
  },
  {
    index: 1,
    className: 'android.widget.Button',
    resourceId: 'com.cordisx.shop:id/btn_checkout',
    text: '立即结算',
    contentDesc: 'Checkout',
    packageName: 'com.cordisx.shop',
    clickable: true,
    enabled: true,
    focused: false,
    selected: false,
    scrollable: false,
    checkable: false,
    checked: false,
    bounds: { x: 180, y: 1800, width: 720, height: 180 },
    depth: 2,
  },
]

const SAMPLE_SNAPSHOT: AdbDeviceSnapshot = {
  serial: 'R5CT123ABC',
  screenshotDataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  screenWidth: 1080,
  screenHeight: 2400,
  nodes: SAMPLE_UI_NODES,
  capturedAtMs: 1_700_000_000_000,
}

const SAMPLE_DEVICES: readonly AdbDeviceDescriptor[] = [
  {
    serial: 'R5CT123ABC',
    state: 'device',
    carrier: 'usb',
    isTcp: false,
    displayName: 'Pixel 9 (R5CT123ABC)',
    model: 'Pixel 9',
    resolution: '1080x2400',
    width: 1080,
    height: 2400,
  },
  {
    serial: '192.168.1.42:5555',
    state: 'device',
    carrier: 'adb',
    isTcp: true,
    displayName: 'Pixel 8 Pro (192.168.1.42:5555)',
    model: 'Pixel 8 Pro',
    resolution: '1344x2992',
    width: 1344,
    height: 2992,
  },
]

function createMockClient(
  nodes: readonly AdbMeshNodeSummary[],
  activities: PaneActivityEventPayload[],
  effects: MobileVisualActionEffect[],
): MobileAdbClient {
  return {
    listMeshAdbNodes: vi.fn(async () => nodes),
    listDevices: vi.fn(async () => SAMPLE_DEVICES),
    getDeviceInfo: vi.fn(async () => ({ resolution: '1080x2400', width: 1080, height: 2400 })),
    screenshot: vi.fn(async () => ({
      dataUrl: SAMPLE_SNAPSHOT.screenshotDataUrl,
      width: 1080,
      height: 2400,
    })),
    dumpUi: vi.fn(async () => SAMPLE_UI_NODES),
    captureSnapshot: vi.fn(async () => SAMPLE_SNAPSHOT),
    tap: vi.fn(async () => ({ ok: true })),
    longPress: vi.fn(async () => ({ ok: true })),
    swipe: vi.fn(async () => ({ ok: true })),
    inputText: vi.fn(async () => ({ ok: true })),
    keyevent: vi.fn(async () => ({ ok: true })),
    connectWireless: vi.fn(async () => ({ connected: true })),
    disconnectWireless: vi.fn(async () => ({ disconnected: true })),
    reportActivityEvent: vi.fn(event => {
      activities.push(event)
    }),
    reportVisualEffect: vi.fn(effect => {
      effects.push(effect)
    }),
  }
}

function setTextareaValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('MobileAdbPane UI, conversation-pane/v1 registration & review/interact workflows', () => {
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
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,Y3JvcHBlZC1hbmRyb2lk')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    domEnv.cleanup()
  })

  it('registers mobile-adb pane via cordisx.conversation-pane/v1 registry, startup queue, and reversible apply(ctx)', () => {
    expect(mobileAdbName).toBe('mobile-adb')
    expect(mobileAdbInject).toEqual([])

    const disposeQueued = registerMobileAdbPaneProvider()
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__?.some(p => p.type === MOBILE_ADB_PANE_TYPE)).toBe(true)
    const provider = globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__![0]!
    expect(provider.title).toBe('安卓手机')
    expect(provider.supportsRemoteNode).toBe(true)
    expect(provider.supportsReviewComments).toBe(true)
    disposeQueued()
    expect(globalThis.__CORDISX_CONVERSATION_PANE_QUEUE_V1__).toHaveLength(0)

    const registered: ConversationPaneProvider[] = []
    const effectCleanups: Array<() => void> = []
    globalThis.__CORDISX_CONVERSATION_PANE_REGISTRY_V1__ = {
      register: item => {
        registered.push(item)
        return () => {
          const idx = registered.indexOf(item)
          if (idx >= 0) registered.splice(idx, 1)
        }
      },
    }

    const disposePlugin = applyMobileAdbPlugin({
      effect: cb => {
        const fn = cb()
        if (typeof fn === 'function') effectCleanups.push(fn)
      },
    })
    expect(registered).toHaveLength(1)
    expect(registered[0]?.type).toBe('mobile-adb')
    expect(effectCleanups).toHaveLength(1)
    disposePlugin()
    expect(registered).toHaveLength(0)
  })

  it('highlights Android widgets, submits Chinese-IME review comment with cropped PNG, and disables 轻操作 for comment-inspect nodes', async () => {
    const submitted: ConversationPaneReviewComment[] = []
    const activities: PaneActivityEventPayload[] = []
    const effects: MobileVisualActionEffect[] = []
    const updatePane = vi.fn()
    const nodes: AdbMeshNodeSummary[] = [
      {
        nodeId: 'node-mac-1',
        displayName: 'MacBook Pro',
        isSelf: true,
        available: true,
        accessLevel: 'comment-inspect',
      },
    ]
    const client = createMockClient(nodes, activities, effects)
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-adb-1',
        type: 'mobile-adb',
        title: '安卓手机',
        targetNodeId: 'node-mac-1',
        params: { serial: 'R5CT123ABC', mode: 'interact' },
        scope: 'conversation',
      },
      activeConversationId: 'conv-88',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async payload => {
        submitted.push(payload)
      }),
    }

    await act(async () => {
      root.render(
        <MobileAdbPane
          context={context}
          client={client}
          disablePolling
          initialNodes={nodes}
          initialDevices={SAMPLE_DEVICES}
          initialSnapshot={SAMPLE_SNAPSHOT}
        />,
      )
    })

    // Fail-closed: mode drops back to 'review' and Annotate toggle is locked ON
    const paneEl = domEnv.container.querySelector('[data-mobile-adb-pane="true"]') as HTMLElement
    expect(paneEl.getAttribute('data-mobile-adb-mode')).toBe('review')
    expect(domEnv.container.querySelector('select')).toBeNull()
    expect(domEnv.container.querySelector('[data-single-row-toolbar="true"]')).not.toBeNull()
    const annotateToggle = domEnv.container.querySelector('[data-action="toggle-annotate-mode"]') as HTMLButtonElement
    expect(annotateToggle.getAttribute('aria-pressed')).toBe('true')
    expect(annotateToggle.getAttribute('aria-disabled')).toBe('true')

    // Mock stage rect (480x640) -> viewportRect: offsetX=105, offsetY=20, renderW=270, renderH=600 (scale=0.25)
    // Button bounds [180,1800][900,1980] -> center device=(540,1890) -> stage=(240, 492)
    const stage = domEnv.container.querySelector('[data-mobile-adb-viewport="true"]') as HTMLDivElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 480,
      height: 640,
      right: 480,
      bottom: 640,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // Hover highlights Android widget
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { clientX: 240, clientY: 492, bubbles: true }))
    })
    const highlight = domEnv.container.querySelector('[data-android-ui-highlight="true"]')
    expect(highlight).not.toBeNull()
    expect(highlight?.textContent).toContain('Button')
    expect(highlight?.textContent).toContain('id/btn_checkout')

    // Click widget opens local Chinese-IME comment popover
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 240, clientY: 492, bubbles: true }))
      stage.dispatchEvent(new MouseEvent('pointerup', { button: 0, clientX: 240, clientY: 492, bubbles: true }))
    })
    const popover = domEnv.container.querySelector('[data-mobile-comment-popover="true"]')
    expect(popover).not.toBeNull()

    const textarea = popover!.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(textarea, '按钮圆角改成 12dp，间距稍微放大一点')
    })

    const sendBtn = popover!.querySelector('[data-submit-mode="send"]') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      paneType: 'mobile-adb',
      targetNodeId: 'node-mac-1',
      selector: 'Button#com.cordisx.shop:id/btn_checkout',
      targetLabel: 'Button "立即结算"',
      comment: '按钮圆角改成 12dp，间距稍微放大一点',
      mode: 'send',
      bounds: { x: 180, y: 1800, width: 720, height: 180 },
    })
    expect(submitted[0]?.domSnippet).toContain('resource-id="com.cordisx.shop:id/btn_checkout"')
    expect(submitted[0]?.screenshotDataUrl).toMatch(/^data:image\/png;base64,/u)
  })

  it('supports tap, swipe (>16px), text input (redacted), Android nav keyevents, visual overlays & persistence', async () => {
    const activities: PaneActivityEventPayload[] = []
    const effects: MobileVisualActionEffect[] = []
    const updatePane = vi.fn()
    const nodes: AdbMeshNodeSummary[] = [
      {
        nodeId: 'node-mac-1',
        displayName: 'MacBook Pro',
        isSelf: true,
        available: true,
        accessLevel: 'full-control',
      },
    ]
    const client = createMockClient(nodes, activities, effects)
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-adb-2',
        type: 'mobile-adb',
        title: '安卓手机',
        targetNodeId: 'node-mac-1',
        params: { serial: 'R5CT123ABC', mode: 'interact' },
        scope: 'conversation',
      },
      activeConversationId: 'conv-89',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => undefined),
    }

    await act(async () => {
      root.render(
        <MobileAdbPane
          context={context}
          client={client}
          disablePolling
          initialNodes={nodes}
          initialDevices={SAMPLE_DEVICES}
          initialSnapshot={SAMPLE_SNAPSHOT}
        />,
      )
    })

    const stage = domEnv.container.querySelector('[data-mobile-adb-viewport="true"]') as HTMLDivElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 480,
      height: 640,
      right: 480,
      bottom: 640,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // 1. Tap -> triggers client.tap + tap ripple overlay
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 240, clientY: 320, bubbles: true }))
      stage.dispatchEvent(new MouseEvent('pointerup', { button: 0, clientX: 242, clientY: 321, bubbles: true }))
    })
    expect(client.tap).toHaveBeenCalledTimes(1)
    expect(domEnv.container.querySelector('[data-effect-action="click"]')).not.toBeNull()

    // 2. Swipe (>16px drag) -> triggers client.swipe + swipe trail SVG overlay
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 240, clientY: 500, bubbles: true }))
      stage.dispatchEvent(new MouseEvent('pointerup', { button: 0, clientX: 240, clientY: 220, bubbles: true }))
    })
    expect(client.swipe).toHaveBeenCalledTimes(1)
    expect(domEnv.container.querySelector('[data-effect-action="swipe"]')).not.toBeNull()

    // 3. Inline text bar -> sends inputText and NEVER leaks raw secret text into telemetry or pill
    const textInput = domEnv.container.querySelector('[data-light-interact-bar="true"] input') as HTMLInputElement
    const sendTextBtn = domEnv.container.querySelector('[data-action="send-quick-text"]') as HTMLButtonElement
    await act(async () => {
      setTextareaValue(textInput, 'SuperSecret123')
    })
    await act(async () => {
      sendTextBtn.click()
    })
    expect(client.inputText).toHaveBeenCalledWith(
      'node-mac-1',
      { serial: 'R5CT123ABC', text: 'SuperSecret123' },
      'full-control',
      { zoneId: undefined, viaNodeId: undefined },
    )
    const textActivity = activities.find(a => a.action === 'interact.input_text')
    expect(textActivity?.summary).not.toContain('SuperSecret123')
    expect(textActivity?.metadata).toMatchObject({ charLength: 14, redacted: true })

    // 4. Bottom Android nav bar BACK / HOME / APP_SWITCH
    const backBtn = domEnv.container.querySelector('[data-android-nav="BACK"]') as HTMLButtonElement
    await act(async () => {
      backBtn.click()
    })
    expect(client.keyevent).toHaveBeenCalledWith(
      'node-mac-1',
      { serial: 'R5CT123ABC', key: 'BACK' },
      'full-control',
      { zoneId: undefined, viaNodeId: undefined },
    )

    // 5. Device switch via cordisx/ui Select persists { targetNodeId, serial, mode } via ctx.updatePane
    expect(domEnv.container.querySelector('select')).toBeNull()
    const deviceTrigger = domEnv.container.querySelector(
      'button.cxr-ui-select-trigger[data-select-id="adb-device"]',
    ) as HTMLButtonElement
    await act(async () => {
      deviceTrigger.click()
    })
    const wirelessOption = document.body.querySelector(
      'button.cxr-ui-select-option[data-option-value="192.168.1.42:5555"]',
    ) as HTMLButtonElement
    expect(wirelessOption).not.toBeNull()
    await act(async () => {
      wirelessOption.click()
    })
    expect(updatePane).toHaveBeenCalledWith(
      expect.objectContaining({
        targetNodeId: 'node-mac-1',
        params: expect.objectContaining({
          targetNodeId: 'node-mac-1',
          serial: '192.168.1.42:5555',
          mode: 'interact',
        }),
      }),
    )

    // 6. Far-left Connection popover contains Node Select, access/carrier badges & Wireless ADB action
    const deviceBtn = domEnv.container.querySelector('[data-action="adb-device-menu"]') as HTMLButtonElement
    await act(async () => {
      deviceBtn.click()
    })
    const devicePopover = document.body.querySelector('[data-adb-device-popover="true"]')
    expect(devicePopover).not.toBeNull()
    expect(devicePopover?.querySelector('[data-adb-access-badge="full-control"]')).not.toBeNull()
    expect(devicePopover?.querySelector('[data-select-id="adb-node"]')).not.toBeNull()
    expect(devicePopover?.querySelector('[data-action="menu-toggle-wireless-connect"]')).not.toBeNull()
    await act(async () => {
      deviceBtn.click()
    })

    // 7. Far-right Settings popover contains Action Overlay Switch & management links (no duplicate Node picker)
    const settingsBtn = domEnv.container.querySelector('[data-action="adb-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      settingsBtn.click()
    })
    const settingsPopover = document.body.querySelector('[data-adb-settings-popover="true"]')
    expect(settingsPopover).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-select-id="adb-node"]')).toBeNull()
    expect(settingsPopover?.querySelector('[data-action="toggle-action-overlay"]')?.getAttribute('role')).toBe('switch')
    expect(settingsPopover?.querySelector('[data-action="open-nodes-settings"]')).not.toBeNull()
    expect(settingsPopover?.querySelector('[data-action="open-observability-settings"]')).not.toBeNull()
    await act(async () => {
      settingsBtn.click()
    })
  })

  it('renders calm empty state with USB debugging guidance and link to Connections / Nodes & Devices when disabled', async () => {
    const nodes: AdbMeshNodeSummary[] = [
      {
        nodeId: 'node-mac-1',
        displayName: 'MacBook Pro',
        isSelf: true,
        available: true,
        accessLevel: 'disabled',
      },
    ]
    const client = createMockClient(nodes, [], [])
    const onNavigate = vi.fn()
    const context: ConversationPaneRenderContext = {
      pane: {
        paneId: 'pane-adb-3',
        type: 'mobile-adb',
        title: '安卓手机',
        targetNodeId: 'node-mac-1',
        params: {},
        scope: 'conversation',
      },
      activeConversationId: null,
      locale: 'zh-CN',
      updatePane: vi.fn(),
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => undefined),
    }

    await act(async () => {
      root.render(
        <MobileAdbPane
          context={context}
          client={client}
          disablePolling
          initialNodes={nodes}
          initialDevices={[]}
          onNavigateToNodesSettings={onNavigate}
        />,
      )
    })

    const empty = domEnv.container.querySelector('[data-adb-empty-state="true"]')
    expect(empty).not.toBeNull()
    expect(empty?.textContent).toContain('mobile-adb')
    const link = empty!.querySelector('[data-action="open-nodes-settings"]') as HTMLAnchorElement
    expect(link).not.toBeNull()
    await act(async () => {
      link.click()
    })
    expect(onNavigate).toHaveBeenCalledWith('/manager/mesh/nodes')
  })
})

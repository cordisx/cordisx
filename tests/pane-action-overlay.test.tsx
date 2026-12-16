// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../packages/cli/src/renderer/react-runtime.js'
import {
  normalizePaneEffectBox,
  normalizePaneEffectPoint,
  PaneActionOverlay,
  type PaneVisualEffectEvent,
} from '../packages/cli/src/pane-effects/ui/index.js'
import { DesktopCuaPane } from '../packages/plugin-desktop-cua/src/ui/index.js'
import type { DesktopCuaPaneClient } from '../packages/plugin-desktop-cua/src/cua-pane-client.js'
import type {
  ConversationPaneRenderContext as DesktopPaneContext,
  CuaMeshNodeSummary,
  CuaWindowInfo,
  CuaWindowSnapshot,
} from '../packages/plugin-desktop-cua/src/types.js'
import { BrowserCdpPane } from '../packages/plugin-browser-cdp/src/ui/BrowserCdpPane.js'
import type { BrowserCdpApiClient } from '../packages/plugin-browser-cdp/src/ui/browser-cdp-api.js'
import type {
  ConversationPaneRenderContext as BrowserPaneContext,
  PublicBrowserSessionSummary,
} from '../packages/plugin-browser-cdp/src/types.js'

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

const SAMPLE_NODES: readonly CuaMeshNodeSummary[] = [
  {
    nodeId: 'node-studio',
    displayName: 'Mac Studio',
    isSelf: true,
    available: true,
    accessLevel: 'interact',
  },
]

const SAMPLE_WINDOWS: readonly CuaWindowInfo[] = [
  {
    windowId: 10725,
    pid: 844,
    appName: 'Feishu',
    title: '架构评审',
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    isOnScreen: true,
  },
]

const SAMPLE_SNAPSHOT: CuaWindowSnapshot = {
  pid: 844,
  windowId: 10725,
  screenshotDataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  screenshotWidth: 1280,
  screenshotHeight: 800,
  scaleFactor: 1,
  windowBounds: { x: 0, y: 0, width: 1280, height: 800 },
  nodes: [],
  capturedAtMs: 1_700_000_000_000,
}

const SAMPLE_BROWSER_SESSION: PublicBrowserSessionSummary = {
  sessionId: 'bs-live-1',
  profileName: 'Dev Chrome',
  mode: 'auto-discover',
  status: 'connected',
  activeTargetId: 'target-1',
  activeUrl: 'https://cordisx.dev',
  activeTitle: 'CordisX',
  targetNodeId: 'node-studio',
  createdAt: '2026-12-15T00:00:00Z',
}

describe('PaneActionOverlay UI, coordinate normalization & pane toolbar toggles', () => {
  let domEnv: ReturnType<typeof setupDom>
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    domEnv = setupDom()
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(domEnv.container)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    domEnv.cleanup()
  })

  it('normalizes points and boxes accurately across letterboxed aspect-fit viewports', () => {
    // 1280x800 content rendered inside 800x600 stage -> renderWidth=800, renderHeight=500, offsetY=50
    const viewportRect = { offsetX: 0, offsetY: 50, renderWidth: 800, renderHeight: 500 }

    const pt = normalizePaneEffectPoint(640, 400, viewportRect, 1280, 800)
    expect(pt).toEqual({ x: 400, y: 300 })

    const box = normalizePaneEffectBox({ x: 320, y: 200, width: 160, height: 80 }, viewportRect, 1280, 800)
    expect(box).toEqual({ x: 200, y: 175, width: 100, height: 50 })
  })

  it('renders gliding AI cursor with idle fade, click/double-click/right-click ripples, swipe SVG, scroll chevron, box flash & masked typing badge', async () => {
    vi.useFakeTimers()
    const viewportRect = { offsetX: 20, offsetY: 10, renderWidth: 640, renderHeight: 400 }

    const effects: PaneVisualEffectEvent[] = [
      {
        id: 'e-click',
        ts: 1000,
        paneType: 'desktop-cua',
        actor: 'ai',
        action: 'click',
        x: 640,
        y: 400,
        viewportWidth: 1280,
        viewportHeight: 800,
        box: { x: 580, y: 376, width: 120, height: 48 },
      },
      {
        id: 'e-dbl',
        ts: 1050,
        paneType: 'desktop-cua',
        actor: 'user',
        action: 'double-click',
        x: 320,
        y: 200,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
      {
        id: 'e-right',
        ts: 1060,
        paneType: 'desktop-cua',
        actor: 'ai',
        action: 'right-click',
        x: 960,
        y: 200,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
      {
        id: 'e-swipe',
        ts: 1080,
        paneType: 'mobile-adb',
        actor: 'ai',
        action: 'swipe',
        x: 200,
        y: 600,
        endX: 800,
        endY: 200,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
      {
        id: 'e-scroll',
        ts: 1100,
        paneType: 'desktop-cua',
        actor: 'ai',
        action: 'scroll',
        x: 640,
        y: 400,
        deltaY: 180,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
      {
        id: 'e-type',
        ts: 1120,
        paneType: 'desktop-cua',
        actor: 'ai',
        action: 'type',
        label: '输入 8 字',
      },
      {
        id: 'e-secret-attempt',
        ts: 1130,
        paneType: 'desktop-cua',
        actor: 'ai',
        action: 'type',
        label: 'SecretPassword999!',
      },
    ]

    await act(async () => {
      root.render(
        <PaneActionOverlay
          enabled={true}
          effects={effects}
          viewportRect={viewportRect}
          contentWidth={1280}
          contentHeight={800}
          locale="zh-CN"
          cursorIdleMs={2400}
        />,
      )
    })

    // Ripples: single click, double-click (2 rings), right-click
    expect(domEnv.container.querySelector('[data-pane-overlay-ripple="click"]')).not.toBeNull()
    const dbl = domEnv.container.querySelector('[data-pane-overlay-ripple="double-click"]')
    expect(dbl).not.toBeNull()
    expect(dbl?.querySelectorAll('.cx-pane-overlay-ripple-ring')).toHaveLength(2)
    expect(domEnv.container.querySelector('[data-pane-overlay-ripple="right-click"]')).not.toBeNull()

    // Swipe trail SVG
    const trail = domEnv.container.querySelector('[data-pane-overlay-trail="swipe"]')
    expect(trail).not.toBeNull()
    expect(trail?.querySelector('line')).not.toBeNull()

    // Scroll chevron
    expect(domEnv.container.querySelector('[data-pane-overlay-scroll="down"]')).not.toBeNull()

    // Target box flash
    expect(domEnv.container.querySelector('[data-pane-overlay-box="true"]')).not.toBeNull()

    // Masked typing badges NEVER display raw password text
    const badges = [...domEnv.container.querySelectorAll('[data-pane-overlay-badge="type"]')]
    expect(badges.length).toBeGreaterThanOrEqual(2)
    expect(badges.map(b => b.textContent).join(' ')).toContain('输入 8 字')
    expect(domEnv.container.textContent).not.toContain('SecretPassword999!')

    // Cursor active at latest positioned AI operation, then fades to idle after 2400ms
    const cursor = domEnv.container.querySelector('[data-pane-overlay-cursor="true"]')
    expect(cursor).not.toBeNull()
    expect(cursor?.getAttribute('data-idle')).toBe('false')

    await act(async () => {
      vi.advanceTimersByTime(2450)
    })
    expect(domEnv.container.querySelector('[data-pane-overlay-cursor="true"]')?.getAttribute('data-idle')).toBe('true')
  })

  it('re-projects active cursor and target box coordinates live when viewportRect resizes', async () => {
    const effects: PaneVisualEffectEvent[] = [
      {
        id: 'e-resize-click',
        ts: 2000,
        paneType: 'desktop-cua',
        actor: 'ai',
        action: 'click',
        x: 640,
        y: 400,
        viewportWidth: 1280,
        viewportHeight: 800,
        box: { x: 320, y: 200, width: 160, height: 80 },
      },
    ]

    await act(async () => {
      root.render(
        <PaneActionOverlay
          enabled={true}
          effects={effects}
          viewportRect={{ offsetX: 0, offsetY: 0, renderWidth: 640, renderHeight: 400 }}
          contentWidth={1280}
          contentHeight={800}
          persistent={true}
        />,
      )
    })

    expect(domEnv.container.querySelector<HTMLElement>('[data-pane-overlay-cursor="true"]')?.style.transform).toBe(
      'translate3d(320px, 200px, 0)',
    )
    expect(domEnv.container.querySelector<HTMLElement>('[data-pane-overlay-box="true"]')?.style.left).toBe('160px')

    // Simulate ResizeObserver updating stage viewportRect
    await act(async () => {
      root.render(
        <PaneActionOverlay
          enabled={true}
          effects={effects}
          viewportRect={{ offsetX: 40, offsetY: 20, renderWidth: 1280, renderHeight: 800 }}
          contentWidth={1280}
          contentHeight={800}
          persistent={true}
        />,
      )
    })

    expect(domEnv.container.querySelector<HTMLElement>('[data-pane-overlay-cursor="true"]')?.style.transform).toBe(
      'translate3d(680px, 420px, 0)',
    )
    expect(domEnv.container.querySelector<HTMLElement>('[data-pane-overlay-box="true"]')?.style.left).toBe('360px')
  })

  it('integrates toolbar toggle ON/OFF and optimistic local ripples in DesktopCuaPane', async () => {
    const mockClient: DesktopCuaPaneClient = {
      listMeshCuaNodes: vi.fn(async () => SAMPLE_NODES),
      listApps: vi.fn(async () => []),
      listWindows: vi.fn(async () => SAMPLE_WINDOWS),
      getWindowState: vi.fn(async () => SAMPLE_SNAPSHOT),
      screenshot: vi.fn(async () => SAMPLE_SNAPSHOT.screenshotDataUrl),
      click: vi.fn(async () => ({ ok: true })),
      doubleClick: vi.fn(async () => ({ ok: true })),
      scroll: vi.fn(async () => ({ ok: true })),
      typeText: vi.fn(async () => ({ ok: true })),
      pressKey: vi.fn(async () => ({ ok: true })),
    }
    const ctx: DesktopPaneContext = {
      pane: { paneId: 'p-1', type: 'desktop-cua', title: 'Feishu', targetNodeId: 'node-studio', params: {} },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        <DesktopCuaPane
          context={ctx}
          client={mockClient}
          disablePolling={true}
          disableEffectsStream={true}
          initialNodes={SAMPLE_NODES}
          initialWindows={SAMPLE_WINDOWS}
          initialSnapshot={SAMPLE_SNAPSHOT}
          initialVisualEffects={[
            {
              id: 'ai-cua-1',
              ts: 1000,
              paneType: 'desktop-cua',
              actor: 'ai',
              action: 'click',
              x: 640,
              y: 360,
              viewportWidth: 1280,
              viewportHeight: 800,
            },
          ]}
          persistentVisualEffects={true}
        />,
      )
    })

    // Default ON: overlay visible with CUA · 点击 pill; Settings popover holds the cordisx/ui Switch
    expect(domEnv.container.querySelector('[data-pane-action-overlay="true"]')).not.toBeNull()
    expect(domEnv.container.textContent).toContain('CUA · 点击')
    const settingsBtn = domEnv.container.querySelector<HTMLButtonElement>('[data-action="cua-settings-menu"]')
    expect(settingsBtn).not.toBeNull()
    await act(async () => {
      settingsBtn!.click()
    })
    const toggleSwitch = document.body.querySelector<HTMLButtonElement>('[data-action="toggle-action-overlay"]')
    expect(toggleSwitch).not.toBeNull()
    expect(toggleSwitch?.getAttribute('role')).toBe('switch')
    expect(toggleSwitch?.getAttribute('aria-checked')).toBe('true')

    // Click switch -> OFF removes overlay
    await act(async () => {
      toggleSwitch!.click()
    })
    expect(toggleSwitch?.getAttribute('aria-checked')).toBe('false')
    expect(domEnv.container.querySelector('[data-pane-action-overlay="true"]')).toBeNull()

    // Click switch -> ON restores overlay
    await act(async () => {
      toggleSwitch!.click()
    })
    expect(toggleSwitch?.getAttribute('aria-checked')).toBe('true')
    expect(domEnv.container.querySelector('[data-pane-action-overlay="true"]')).not.toBeNull()
  })

  it('integrates toolbar toggle ON/OFF and optimistic local feedback in BrowserCdpPane', async () => {
    const mockApi: BrowserCdpApiClient = {
      listProfiles: vi.fn(async () => ({ profiles: [] })),
      saveProfile: vi.fn(async () => ({}) as never),
      deleteProfile: vi.fn(async () => {}),
      discoverLocal: vi.fn(async () => []),
      startSession: vi.fn(async () => SAMPLE_BROWSER_SESSION),
      stopSession: vi.fn(async () => {}),
      listTargets: vi.fn(async () => []),
      createTarget: vi.fn(async () => []),
      activateTarget: vi.fn(async () => []),
      closeTarget: vi.fn(async () => []),
      navigate: vi.fn(async () => ({ ok: true as const })),
      setViewport: vi.fn(async () => {}),
      inspectPoint: vi.fn(async () => ({
        selector: 'button',
        tagName: 'button',
        textSnippet: 'Run',
        box: { x: 100, y: 100, width: 80, height: 32 },
        keyStyles: {},
      })),
      captureScreenshot: vi.fn(async () => ({ dataUrl: '', width: 1280, height: 800 })),
      interact: vi.fn(async () => {}),
      buildStreamWsUrl: vi.fn(() => 'ws://127.0.0.1/api/browser-cdp/stream'),
    }
    const ctx: BrowserPaneContext = {
      pane: { paneId: 'p-2', type: 'browser-cdp', title: 'Dev Chrome', targetNodeId: 'node-studio', params: {} },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        <BrowserCdpPane
          context={ctx}
          apiClient={mockApi}
          disableWebSocket={true}
          disableEffectsStream={true}
          initialSession={SAMPLE_BROWSER_SESSION}
          initialVisualEffects={[
            {
              id: 'ai-cdp-1',
              ts: 1000,
              paneType: 'browser-cdp',
              actor: 'ai',
              action: 'click',
              x: 480,
              y: 260,
              viewportWidth: 1280,
              viewportHeight: 800,
            },
          ]}
          persistentVisualEffects={true}
        />,
      )
    })

    expect(domEnv.container.querySelector('[data-pane-action-overlay="true"]')).not.toBeNull()
    expect(domEnv.container.textContent).toContain('CDP · 点击')
    const settingsBtn = domEnv.container.querySelector<HTMLButtonElement>('[data-action="browser-settings-menu"]')
    expect(settingsBtn).not.toBeNull()
    await act(async () => {
      settingsBtn!.click()
    })
    // #1650: BrowserCdpPane keeps action effects ON by default without cluttering the [⋮] menu;
    // disabling via pane params (`showActionOverlay: false`) turns the overlay off cleanly.
    expect(document.body.querySelector('[data-action="toggle-action-overlay"]')).toBeNull()

    await act(async () => {
      root.render(
        <BrowserCdpPane
          context={{
            ...ctx,
            pane: { ...ctx.pane, params: { showActionOverlay: false } },
          }}
          apiClient={mockApi}
          disableWebSocket={true}
          disableEffectsStream={true}
          initialSession={SAMPLE_BROWSER_SESSION}
          initialVisualEffects={[
            {
              id: 'ai-cdp-1',
              ts: 1000,
              paneType: 'browser-cdp',
              actor: 'ai',
              action: 'click',
              x: 480,
              y: 260,
              viewportWidth: 1280,
              viewportHeight: 800,
            },
          ]}
          persistentVisualEffects={true}
        />,
      )
    })
    expect(domEnv.container.querySelector('[data-pane-action-overlay="true"]')).toBeNull()
  })
})

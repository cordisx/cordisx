// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import {
  clampAnchor as clampDesktopAnchor,
  computeHighlightTagPlacement as computeDesktopHighlightTagPlacement,
} from '../../plugin-desktop-cua/src/ui/desktop-cua-pane-utils.js'
import {
  clampAnchor as clampMobileAnchor,
  computeHighlightTagPlacement as computeMobileHighlightTagPlacement,
} from '../../plugin-mobile-adb/src/ui/mobile-adb-pane-utils.js'
import {
  clampAnchor,
  computeHighlightTagPlacement,
  estimateHighlightTagWidth,
} from '../src/ui/browser-cdp-pane-utils.js'
import { BrowserCdpStage } from '../src/ui/BrowserCdpStage.js'
import { BrowserCdpToolbar } from '../src/ui/BrowserCdpToolbar.js'
import { createBrowserStreamMetricsStore, formatStreamMetricsPillText } from '../src/ui/stream-transport.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES_ROOT = path.resolve(PLUGIN_ROOT, '..')

describe('Stage highlight tag 4-edge boundary placement, comment popover clamping & toolbar stream pill polish', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.restoreAllMocks()
  })

  it('places highlight tags above, below, inside, and horizontally clamped across all 4 stage edges', () => {
    // 1. Center box -> prefers above
    const center = computeHighlightTagPlacement({
      boxLeft: 200,
      boxTop: 180,
      boxWidth: 120,
      boxHeight: 40,
      stageWidth: 800,
      stageHeight: 600,
      tagWidth: 140,
      tagHeight: 22,
    })
    expect(center).toEqual({ left: 200, top: 152, maxWidth: 320, placement: 'above' })

    // 2. Top-edge box (top: 4px, right below address bar) -> flips below, never < 6px!
    const topEdge = computeHighlightTagPlacement({
      boxLeft: 24,
      boxTop: 4,
      boxWidth: 320,
      boxHeight: 36,
      stageWidth: 800,
      stageHeight: 600,
      tagWidth: 160,
      tagHeight: 22,
    })
    expect(topEdge.placement).toBe('below')
    expect(topEdge.top).toBe(46)
    expect(topEdge.top).toBeGreaterThanOrEqual(4 + 36)
    expect(topEdge.top).toBeGreaterThanOrEqual(6)

    // 3. Full-height box -> falls back to inside, strictly within [6, stageHeight - 6]
    const fullHeight = computeHighlightTagPlacement({
      boxLeft: 0,
      boxTop: 0,
      boxWidth: 800,
      boxHeight: 600,
      stageWidth: 800,
      stageHeight: 600,
      tagWidth: 180,
      tagHeight: 22,
    })
    expect(fullHeight.placement).toBe('inside')
    expect(fullHeight.left).toBe(6)
    expect(fullHeight.top).toBe(6)
    expect(fullHeight.top + 22).toBeLessThanOrEqual(600 - 6)

    // 4. Right-edge box -> clamped horizontally so left + tagWidth <= stageWidth - 6
    const rightEdge = computeHighlightTagPlacement({
      boxLeft: 740,
      boxTop: 220,
      boxWidth: 54,
      boxHeight: 32,
      stageWidth: 800,
      stageHeight: 600,
      tagWidth: 180,
      tagHeight: 22,
    })
    expect(rightEdge.placement).toBe('above')
    expect(rightEdge.left).toBe(614)
    expect(rightEdge.left + 180).toBeLessThanOrEqual(800 - 6)

    // 5. Left-edge negative overflow & narrow stage -> clamped inside [6, stageWidth - 6]
    const narrowLeft = computeHighlightTagPlacement({
      boxLeft: -24,
      boxTop: 100,
      boxWidth: 40,
      boxHeight: 24,
      stageWidth: 200,
      stageHeight: 300,
      tagWidth: 260,
      tagHeight: 22,
    })
    expect(narrowLeft.left).toBe(6)
    expect(narrowLeft.maxWidth).toBe(188)
    expect(narrowLeft.left + narrowLeft.maxWidth).toBeLessThanOrEqual(200 - 6)

    // Sibling desktop-cua & mobile-adb helpers share the exact same 4-edge safety
    const desktopTop = computeDesktopHighlightTagPlacement({
      boxLeft: 10,
      boxTop: 4,
      boxWidth: 120,
      boxHeight: 28,
      stageWidth: 640,
      stageHeight: 480,
      tagWidth: 140,
    })
    expect(desktopTop.placement).toBe('below')
    expect(desktopTop.top).toBe(38)

    const mobileRight = computeMobileHighlightTagPlacement({
      boxLeft: 320,
      boxTop: 120,
      boxWidth: 50,
      boxHeight: 32,
      stageWidth: 380,
      stageHeight: 680,
      tagWidth: 160,
    })
    expect(mobileRight.left + 160).toBeLessThanOrEqual(380 - 6)
    expect(estimateHighlightTagWidth('div.header', 280)).toBeGreaterThanOrEqual(64)
  })

  it('clamps BrowserCommentPopover & sibling comment popovers inside all 4 stage edges with border-box sizing', () => {
    // Top edge
    const topAnchor = clampAnchor({ x: 60, y: 2, width: 100, height: 24 }, 800, 600)
    expect(topAnchor.top).toBe(10)
    expect(topAnchor.left).toBe(170)

    // Bottom edge -> accounts for 220px popover height so buttons never clip
    const bottomAnchor = clampAnchor({ x: 60, y: 580, width: 100, height: 20 }, 800, 600)
    expect(bottomAnchor.top + 220).toBeLessThanOrEqual(600 - 10)

    // Right edge -> flips cleanly to the left of the clicked box without overflowing right edge
    const rightAnchor = clampAnchor({ x: 740, y: 200, width: 48, height: 32 }, 800, 600)
    expect(rightAnchor.left).toBe(740 - 316 - 10)
    expect(rightAnchor.left + 316).toBeLessThanOrEqual(800 - 10)

    // Left edge negative -> clamped to >= 10
    const leftAnchor = clampAnchor({ x: -30, y: 200, width: 12, height: 20 }, 800, 600)
    expect(leftAnchor.left).toBeGreaterThanOrEqual(10)

    // Sibling desktop-cua & mobile-adb clampAnchor + box-sizing: border-box CSS contracts
    expect(clampDesktopAnchor({ x: 750, y: 580, width: 30, height: 20 }, 800, 600)).toEqual({
      left: 750 - 316 - 10,
      top: 600 - 220 - 10,
    })
    expect(clampMobileAnchor({ x: 350, y: 650, width: 24, height: 24 }, 400, 680).left).toBeGreaterThanOrEqual(10)

    const browserCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')
    const desktopCss = readFileSync(path.join(PACKAGES_ROOT, 'plugin-desktop-cua/src/ui/desktop-cua.css'), 'utf8')
    const mobileCss = readFileSync(path.join(PACKAGES_ROOT, 'plugin-mobile-adb/src/ui/mobile-adb.css'), 'utf8')
    expect(browserCss).toMatch(/\.cxb-popover\s*\{[^}]*box-sizing:\s*border-box;/su)
    expect(desktopCss).toMatch(/\.cxc-popover\s*\{[^}]*box-sizing:\s*border-box;/su)
    expect(mobileCss).toMatch(/\.cxm-popover\s*\{[^}]*box-sizing:\s*border-box;/su)

    // Refined textarea (`resize: none`) & non-clipping highlight tag flex contracts across all 3 panes
    for (
      const [css, prefix] of [
        [browserCss, 'cxb'],
        [desktopCss, 'cxc'],
        [mobileCss, 'cxm'],
      ] as const
    ) {
      expect(css).toMatch(new RegExp(`\\.${prefix}-popover-textarea\\s*\\{[^}]*resize:\\s*none;`, 'su'))
      expect(css).toMatch(
        new RegExp(`\\.${prefix}-highlight-tag-label\\s*\\{[^}]*text-overflow:\\s*ellipsis;`, 'su'),
      )
      expect(css).toMatch(
        new RegExp(
          `\\.${prefix}-highlight-tag-size\\s*\\{[^}]*flex-shrink:\\s*0;[^}]*font-variant-numeric:\\s*tabular-nums;`,
          'su',
        ),
      )
    }
  })

  it('renders .cxb-highlight-tag as a stage sibling with data-placement and strict stage clamping', async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const runtimeHandle = installSharedReactRuntime(document, { externalStyles: true })
    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
      runtimeHandle.dispose()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })

    const renderStageWithBox = async (box: { x: number; y: number; width: number; height: number }) => {
      await act(async () => {
        root!.render(
          <BrowserCdpStage
            zh
            locale="zh-CN"
            mode="review"
            viewportMode="fit-pane"
            session={{
              sessionId: 'bs-stage-1',
              profileName: 'Chrome',
              mode: 'auto-discover',
              status: 'connected',
              createdAt: new Date().toISOString(),
            }}
            stageRef={createRef()}
            canvasRef={createRef()}
            videoRef={createRef()}
            webrtcActive={false}
            hasPaintedFrame
            disableWebSocket
            streamState="connected"
            showEffects={false}
            visualEffects={[]}
            viewportRect={{ offsetX: 0, offsetY: 0, renderWidth: 800, renderHeight: 600 }}
            frameDimensions={{ width: 800, height: 600 }}
            persistentVisualEffects={false}
            highlightRect={{
              left: box.x,
              top: box.y,
              width: box.width,
              height: box.height,
              stageWidth: 800,
              stageHeight: 600,
            }}
            highlightStyle={{
              left: `${box.x}px`,
              top: `${box.y}px`,
              width: `${box.width}px`,
              height: `${box.height}px`,
            }}
            hoverInspect={{
              selector: 'header.top-nav > button.primary-action',
              tagName: 'button',
              box,
              textSnippet: 'Action',
              sourceUrl: 'https://example.com/',
            }}
            submittingComment={false}
            openWindows={[]}
            connecting={false}
            onPointerMove={() => {}}
            onPointerLeave={() => {}}
            onPointerDown={() => {}}
            onPointerUp={() => {}}
            onPointerCancel={() => {}}
            onUseManagedFallback={() => {}}
            onRetryAddressOpen={() => {}}
            onOpenManageAccounts={() => {}}
            onDismissAddressBanner={() => {}}
            onRetryStream={() => {}}
            onSubmitComment={async () => {}}
            onCancelComment={() => {}}
            onAttachWindow={() => {}}
          />,
        )
      })
    }

    // Top-edge box -> sibling tag flips below (top >= boxBottom and >= 6px)
    await renderStageWithBox({ x: 16, y: 4, width: 220, height: 34 })
    const highlightBox = host.querySelector<HTMLElement>('[data-dom-highlight="true"]')
    const tagTop = host.querySelector<HTMLElement>('[data-dom-highlight-tag="true"]')
    expect(highlightBox).not.toBeNull()
    expect(tagTop).not.toBeNull()
    expect(highlightBox!.contains(tagTop!)).toBe(false)
    expect(tagTop!.getAttribute('data-placement')).toBe('below')
    expect(Number.parseFloat(tagTop!.style.top)).toBeGreaterThanOrEqual(38)
    expect(tagTop!.querySelector('.cxb-highlight-tag-label')?.textContent).toBe(
      'header.top-nav > button.primary-action',
    )
    expect(tagTop!.querySelector('.cxb-highlight-tag-size')?.textContent).toBe('220×34')

    // Full-height box -> inside
    await renderStageWithBox({ x: 0, y: 0, width: 800, height: 600 })
    const tagFull = host.querySelector<HTMLElement>('[data-dom-highlight-tag="true"]')
    expect(tagFull!.getAttribute('data-placement')).toBe('inside')
    expect(Number.parseFloat(tagFull!.style.top)).toBeGreaterThanOrEqual(6)

    // Right-edge box -> horizontally clamped inside stageWidth - 6
    await renderStageWithBox({ x: 740, y: 200, width: 50, height: 30 })
    const tagRight = host.querySelector<HTMLElement>('[data-dom-highlight-tag="true"]')
    expect(tagRight!.getAttribute('data-placement')).toBe('above')
    expect(Number.parseFloat(tagRight!.style.left)).toBeLessThan(740)
  })

  it('renders transport icon + live FPS + quality preset on BrowserStreamFpsPill without "Binary" jargon, uses unified 30px height, and opens its own anchored stream popover directly', async () => {
    expect(formatStreamMetricsPillText({ activeTransport: 'binary', fps: 0 }, true)).toBe('极速逐帧流')
    expect(formatStreamMetricsPillText({ activeTransport: 'binary', fps: 0 }, false)).toBe('Fast frames')
    expect(formatStreamMetricsPillText({ activeTransport: 'h264', fps: 0 })).toBe('H.264')
    expect(formatStreamMetricsPillText({ activeTransport: 'webrtc', fps: 60 })).toBe('WebRTC · 60 fps')

    const browserCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')
    expect(browserCss).toMatch(/\.cxb-toolbar\s*\{[^}]*--cxb-toolbar-control-h:\s*30px;/su)
    expect(browserCss).toMatch(
      /\.cxb-toolbar\s*\{[^}]*--cxb-toolbar-control-radius:\s*var\(--cx-control-radius,\s*8px\);/su,
    )
    expect(browserCss).toMatch(
      /\.cxb-toolbar\s+\.cxr-ui-icon-button\[data-size\]\s*\{[^}]*width:\s*var\(--cxb-toolbar-control-h\);[^}]*height:\s*var\(--cxb-toolbar-control-h\);[^}]*border-radius:\s*var\(--cxb-toolbar-control-radius\);/su,
    )
    expect(browserCss).toMatch(
      /\.cxb-toolbar\s+\.cxr-ui-input\.cxb-url-input\s*\{[^}]*height:\s*var\(--cxb-toolbar-control-h\);[^}]*min-height:\s*var\(--cxb-toolbar-control-h\);[^}]*border-radius:\s*var\(--cxb-toolbar-control-radius\);/su,
    )
    expect(browserCss).toMatch(/\.cxb-stream-pill\s*\{[^}]*border:\s*none;/su)
    expect(browserCss).toMatch(/\.cxb-stream-pill\s*\{[^}]*background:\s*transparent;/su)
    expect(browserCss).toMatch(
      /\.cxb-stream-pill\s*\{[^}]*border-radius:\s*var\(--cxb-toolbar-control-radius,\s*8px\);/su,
    )
    expect(browserCss).toMatch(/\.cxb-stream-pill\s*\{[^}]*height:\s*var\(--cxb-toolbar-control-h,\s*30px\);/su)
    expect(browserCss).toMatch(/\.cxb-stream-pill\s*\{[^}]*min-height:\s*var\(--cxb-toolbar-control-h,\s*30px\);/su)
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const runtimeHandle = installSharedReactRuntime(document, { externalStyles: true })
    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
      runtimeHandle.dispose()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })

    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('binary', { autoReason: 'local-low-latency' })

    await act(async () => {
      root!.render(
        <BrowserCdpToolbar
          zh
          nodes={[{ nodeId: 'self', displayName: '本机', isSelf: true, health: 'healthy' }]}
          selectedNodeId="self"
          profiles={[]}
          discovered={[]}
          selectedSource=""
          session={{
            sessionId: 'bs-tb-1',
            profileName: 'Chrome',
            mode: 'auto-discover',
            status: 'connected',
            createdAt: new Date().toISOString(),
          }}
          urlInput="https://example.com/"
          mode="interact"
          viewportMode="fit-pane"
          streamMode="auto"
          streamQuality="balanced"
          streamMetricsStore={metricsStore}
          zoomPercent={100}
          isFullscreen={false}
          historyEntries={[]}
          onSelectNode={() => {}}
          onSelectSource={() => {}}
          onStreamModeChange={() => {}}
          onStreamQualityChange={() => {}}
          onNavigate={() => {}}
          onCopyUrl={() => {}}
          onOpenExternalUrl={() => {}}
          onOpenHistoryUrl={() => {}}
          onOpenAllHistory={() => {}}
          onZoomChange={() => {}}
          onToggleFullscreen={() => {}}
          onUrlInputChange={() => {}}
          onModeChange={() => {}}
          onToggleViewportMode={() => {}}
          onNavigateToSettings={() => {}}
        />,
      )
    })

    const pill = host.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')
    expect(pill).not.toBeNull()
    expect(pill!.tagName).toBe('BUTTON')
    expect(pill!.textContent).not.toContain('Binary')
    expect(pill!.querySelector('[data-stream-transport-icon="binary"]')).not.toBeNull()
    expect(pill!.querySelector('[data-stream-pill-fps="true"]')?.textContent).toBe('--')
    expect(pill!.textContent).not.toContain('fps')
    expect(pill!.querySelector('[data-stream-pill-quality="balanced"]')?.textContent).toBe('均衡')

    // Updating transport + live FPS re-renders ONLY the pill with WebRTC icon and live FPS
    await act(async () => {
      metricsStore.setTransport('webrtc', { autoReason: 'managed-webrtc' })
      metricsStore.recordFrame(60)
      metricsStore.start()
    })
    expect(pill!.querySelector('[data-stream-transport-icon="webrtc"]')).not.toBeNull()
    metricsStore.stop()

    // Clicking the pill directly opens its OWN anchored stream/quality popover (does NOT open [⋮] settings menu!)
    await act(async () => {
      pill!.click()
    })
    const streamPopover = document.querySelector<HTMLElement>('[data-browser-stream-popover="true"]')
    expect(streamPopover).not.toBeNull()
    expect(document.querySelector('[data-browser-settings-popover="true"]')).toBeNull()
    expect(streamPopover!.textContent).toContain('逐帧')
    expect(streamPopover!.querySelector<HTMLButtonElement>('[data-stream-mode-option="binary"]')?.title).toBe(
      '极速逐帧流',
    )
    expect(streamPopover!.textContent).not.toContain('二进制')
    expect(streamPopover!.textContent).not.toContain('Binary')
    expect(streamPopover!.textContent).toContain('流畅')
    expect(streamPopover!.querySelector<HTMLButtonElement>('[data-stream-quality-option="smooth"]')?.title).toBe(
      '极速流畅 · 1x · 2M',
    )
    expect(streamPopover!.textContent).toContain('均衡')
    expect(streamPopover!.textContent).toContain('高清')

    // Opening [⋮] closes the stream popover, and [⋮] does NOT duplicate the stream submenu
    const moreBtn = host.querySelector<HTMLButtonElement>('[data-action="browser-settings-menu"]')
    expect(moreBtn).not.toBeNull()
    await act(async () => {
      moreBtn!.click()
    })
    expect(document.querySelector('[data-browser-stream-popover="true"]')).toBeNull()
    const settingsPopover = document.querySelector<HTMLElement>('[data-browser-settings-popover="true"]')
    expect(settingsPopover).not.toBeNull()
    expect(settingsPopover!.querySelector('[data-action="menu-stream-mode-trigger"]')).toBeNull()

    // Clicking the stream pill closes [⋮] and opens the stream popover again
    await act(async () => {
      pill!.click()
    })
    expect(document.querySelector('[data-browser-settings-popover="true"]')).toBeNull()
    expect(document.querySelector('[data-browser-stream-popover="true"]')).not.toBeNull()
  })

  it('locks BrowserStreamFpsPill trigger button to exact 30px height and 8px radius tokens and outranks taller Host button rules', async () => {
    const browserCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')

    // Stream pill selector must carry toolbar-scoped specificity matching/exceeding Host button rules
    const streamPillRuleMatch =
      /\.cxb-toolbar\s+\.cxb-stream-pill\[data-browser-stream-pill\],\s*\.cxb-toolbar\s+button\.cxb-stream-pill\.cxb-stream-pill--interactive\[data-browser-stream-pill\],\s*\.cxb-stream-pill\s*\{([^}]*)\}/su
        .exec(browserCss)
    expect(streamPillRuleMatch, 'toolbar-scoped .cxb-stream-pill rule block must exist').not.toBeNull()
    const streamPillDecl = streamPillRuleMatch![1]!
    expect(streamPillDecl).toMatch(/appearance:\s*none;/u)
    expect(streamPillDecl).toMatch(/height:\s*var\(--cxb-toolbar-control-h,\s*30px\);/u)
    expect(streamPillDecl).toMatch(/min-height:\s*var\(--cxb-toolbar-control-h,\s*30px\);/u)
    expect(streamPillDecl).toMatch(/max-height:\s*var\(--cxb-toolbar-control-h,\s*30px\);/u)
    expect(streamPillDecl).toMatch(/margin:\s*0;/u)
    expect(streamPillDecl).toMatch(/padding:\s*0 7px;/u)
    expect(streamPillDecl).toMatch(/box-sizing:\s*border-box;/u)
    expect(streamPillDecl).toMatch(/border:\s*none;/u)
    expect(streamPillDecl).toMatch(/border-radius:\s*var\(--cxb-toolbar-control-radius,\s*8px\);/u)
    expect(streamPillDecl).toMatch(/line-height:\s*1;/u)

    // Hover & expanded states must also carry toolbar-scoped specificity so they outrank the base rule
    expect(browserCss).toMatch(
      /\.cxb-toolbar\s+button\.cxb-stream-pill\.cxb-stream-pill--interactive\[data-browser-stream-pill\]:hover,/su,
    )
    expect(browserCss).toMatch(
      /\.cxb-toolbar\s+button\.cxb-stream-pill\.cxb-stream-pill--interactive\[data-browser-stream-pill\]\[aria-expanded="true"\],/su,
    )

    // Verify real CSS cascade in JSDOM (Host CSS loaded first, plugin stylesheet loaded after) AND
    // confirm selector specificity (0,4,1) strictly outranks Host button rules such as
    // `.manager-content button:not(.cxh-search-clear)` (0,2,1) regardless of stylesheet order.
    const pillButtonSelector =
      '.cxb-toolbar button.cxb-stream-pill.cxb-stream-pill--interactive[data-browser-stream-pill]'
    expect(browserCss.replace(/\s+/gu, ' ')).toContain(pillButtonSelector)
    const pillClassAttrCount = (pillButtonSelector.match(/\.[a-z0-9_-]+|\[[^\]]+\]/giu) ?? []).length
    const pillTypeCount = (pillButtonSelector.match(/(?:^|\s)button\b/giu) ?? []).length
    expect([0, pillClassAttrCount, pillTypeCount]).toEqual([0, 4, 1])
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const runtimeHandle = installSharedReactRuntime(document, { externalStyles: true })
    const styleEl = document.createElement('style')
    styleEl.textContent = [
      `.manager-content button:not(.cxh-search-clear) {
        min-height: 36px;
        height: 36px;
        padding: 6px 12px;
        border: 1px solid rgb(255, 0, 0);
        border-radius: 999px;
      }`,
      browserCss
        .replaceAll('var(--cxb-toolbar-control-h, 30px)', '30px')
        .replaceAll('var(--cxb-toolbar-control-h)', '30px')
        .replaceAll('var(--cxb-toolbar-control-radius, 8px)', '8px')
        .replaceAll('var(--cxb-toolbar-control-radius)', '8px'),
    ].join('\n')
    document.head.appendChild(styleEl)

    const host = document.createElement('div')
    host.className = 'manager-content cxb-root'
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
      styleEl.remove()
      runtimeHandle.dispose()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })

    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('binary', { qualityMode: 'auto', resolvedQuality: 'sharp' })

    await act(async () => {
      root!.render(
        <BrowserCdpToolbar
          zh
          nodes={[{ nodeId: 'self', displayName: '本机', isSelf: true, health: 'healthy' }]}
          selectedNodeId="self"
          profiles={[]}
          discovered={[]}
          selectedSource=""
          session={{
            sessionId: 'bs-tb-height-1',
            profileName: 'Chrome',
            mode: 'auto-discover',
            status: 'connected',
            createdAt: new Date().toISOString(),
          }}
          urlInput="https://example.com/"
          mode="interact"
          viewportMode="fit-pane"
          streamMode="auto"
          streamQuality="sharp"
          streamMetricsStore={metricsStore}
          zoomPercent={100}
          isFullscreen={false}
          historyEntries={[]}
          onSelectNode={() => {}}
          onSelectSource={() => {}}
          onStreamModeChange={() => {}}
          onStreamQualityChange={() => {}}
          onNavigate={() => {}}
          onCopyUrl={() => {}}
          onOpenExternalUrl={() => {}}
          onOpenHistoryUrl={() => {}}
          onOpenAllHistory={() => {}}
          onZoomChange={() => {}}
          onToggleFullscreen={() => {}}
          onUrlInputChange={() => {}}
          onModeChange={() => {}}
          onToggleViewportMode={() => {}}
          onNavigateToSettings={() => {}}
        />,
      )
    })

    const urlBar = host.querySelector<HTMLElement>('.cxb-url-input')!
    const iconBtn = host.querySelector<HTMLButtonElement>('[data-action="browser-settings-menu"]')!
    const streamPill = host.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')!
    expect(urlBar).not.toBeNull()
    expect(iconBtn).not.toBeNull()
    expect(streamPill).not.toBeNull()

    const urlStyle = window.getComputedStyle(urlBar)
    const iconStyle = window.getComputedStyle(iconBtn)
    const pillStyle = window.getComputedStyle(streamPill)

    expect(pillStyle.height).toBe('30px')
    expect(pillStyle.minHeight).toBe('30px')
    expect(pillStyle.maxHeight).toBe('30px')
    expect(pillStyle.borderRadius).toBe('8px')
    expect(pillStyle.boxSizing).toBe('border-box')
    expect(pillStyle.paddingTop).toBe('0px')
    expect(pillStyle.paddingBottom).toBe('0px')
    expect(pillStyle.borderTopStyle).not.toBe('solid')
    expect(pillStyle.borderTopWidth).not.toBe('1px')

    // Exact parity with adjacent URL bar and icon button
    expect(pillStyle.height).toBe(urlStyle.height)
    expect(pillStyle.borderRadius).toBe(urlStyle.borderRadius)
    expect(pillStyle.height).toBe(iconStyle.height)
    expect(pillStyle.borderRadius).toBe(iconStyle.borderRadius)
  })

  it('portals [⋮] dropdown and submenus inside document.fullscreenElement (Top Layer) and above CSS fullscreen overlays', async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const runtimeHandle = installSharedReactRuntime(document, { externalStyles: true })
    const cxrRoot = document.createElement('div')
    cxrRoot.className = 'cxr-root'
    const fullscreenDock = document.createElement('div')
    fullscreenDock.setAttribute('data-fullscreen-dock', 'true')
    cxrRoot.appendChild(fullscreenDock)
    document.body.appendChild(cxrRoot)

    let activeFullscreenElement: Element | null = fullscreenDock
    const origDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'fullscreenElement')
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => activeFullscreenElement,
    })

    let root: Root | null = createRoot(fullscreenDock)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      if (origDescriptor) {
        Object.defineProperty(document, 'fullscreenElement', origDescriptor)
      } else {
        delete (document as unknown as { fullscreenElement?: Element | null }).fullscreenElement
      }
      cxrRoot.remove()
      runtimeHandle.dispose()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })

    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('binary', { autoReason: 'local-low-latency' })

    await act(async () => {
      root!.render(
        <BrowserCdpToolbar
          zh
          nodes={[{ nodeId: 'self', displayName: '本机', isSelf: true, health: 'healthy' }]}
          selectedNodeId="self"
          profiles={[]}
          discovered={[]}
          selectedSource=""
          session={{
            sessionId: 'bs-fs-1',
            profileName: 'Chrome',
            mode: 'auto-discover',
            status: 'connected',
            createdAt: new Date().toISOString(),
          }}
          urlInput="https://example.com/"
          mode="interact"
          viewportMode="fit-pane"
          streamMode="auto"
          streamQuality="balanced"
          streamMetricsStore={metricsStore}
          zoomPercent={100}
          isFullscreen
          historyEntries={[]}
          onSelectNode={() => {}}
          onSelectSource={() => {}}
          onStreamModeChange={() => {}}
          onStreamQualityChange={() => {}}
          onNavigate={() => {}}
          onCopyUrl={() => {}}
          onOpenExternalUrl={() => {}}
          onOpenHistoryUrl={() => {}}
          onOpenAllHistory={() => {}}
          onZoomChange={() => {}}
          onToggleFullscreen={() => {}}
          onUrlInputChange={() => {}}
          onModeChange={() => {}}
          onToggleViewportMode={() => {}}
          onNavigateToSettings={() => {}}
        />,
      )
    })

    // 1. Native Fullscreen active: clicking Stream pill MUST portal its anchored popover inside `fullscreenDock` (Top Layer)!
    const streamPill = fullscreenDock.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')
    expect(streamPill).not.toBeNull()
    await act(async () => {
      streamPill!.click()
    })
    const streamFsPopover = fullscreenDock.querySelector<HTMLElement>('[data-browser-stream-popover="true"]')
    expect(streamFsPopover).not.toBeNull()
    expect(fullscreenDock.contains(streamFsPopover!)).toBe(true)
    expect(streamFsPopover!.closest<HTMLElement>('.cxr-ui-popover__content')!.parentElement).toBe(fullscreenDock)

    // 2. Native Fullscreen active: clicking `button[aria-label="更多选项"]` closes stream popover and portals inside `fullscreenDock` (not cxrRoot/body)!
    const moreBtn = fullscreenDock.querySelector<HTMLButtonElement>('button[aria-label="更多选项"]')
    expect(moreBtn).not.toBeNull()
    await act(async () => {
      moreBtn!.click()
    })
    expect(fullscreenDock.querySelector('[data-browser-stream-popover="true"]')).toBeNull()
    const settingsPopover = fullscreenDock.querySelector<HTMLElement>('[data-browser-settings-popover="true"]')
    expect(settingsPopover).not.toBeNull()
    expect(fullscreenDock.contains(settingsPopover!)).toBe(true)
    const portalShell = settingsPopover!.closest<HTMLElement>('.cxr-ui-popover__content')
    expect(portalShell).not.toBeNull()
    expect(portalShell!.parentElement).toBe(fullscreenDock)
    expect(portalShell!.style.visibility).toBe('visible')

    // 3. Exiting native fullscreen while open seamlessly re-portals back into `.cxr-root`
    await act(async () => {
      activeFullscreenElement = null
      document.dispatchEvent(new Event('fullscreenchange'))
    })
    const movedPopover = cxrRoot.querySelector<HTMLElement>('[data-browser-settings-popover="true"]')
    expect(movedPopover).not.toBeNull()
    expect(movedPopover!.closest<HTMLElement>('.cxr-ui-popover__content')!.parentElement).toBe(cxrRoot)

    // 3. CSS fullscreen overlay z-index contract: `.cxb-popover-panel` strictly sits above `.cxb-root--fullscreen` (9999)
    const browserCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')
    const fsZMatch = /\.cxb-root--fullscreen\s*\{[^}]*z-index:\s*(\d+)/su.exec(browserCss)
    const popZMatch = /\.cxb-popover-panel\s*\{[^}]*z-index:\s*(\d+)/su.exec(browserCss)
    expect(fsZMatch).not.toBeNull()
    expect(popZMatch).not.toBeNull()
    expect(Number(popZMatch![1])).toBeGreaterThan(Number(fsZMatch![1]))
  })
})

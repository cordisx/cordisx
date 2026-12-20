// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { BrowserMeshNodeSummary, PublicBrowserProfile } from '../src/types.js'
import {
  BrowserCdpToolbar,
  type BrowserCdpToolbarProps,
  resolveBrowserToolbarDensity,
  TOOLBAR_FOLD_INSTANCE_BELOW_PX,
  TOOLBAR_HYSTERESIS_PX,
  TOOLBAR_ICON_STREAM_BELOW_PX,
} from '../src/ui/BrowserCdpToolbar.js'
import { BrowserStreamFpsPill } from '../src/ui/BrowserStreamModeMenu.js'
import {
  classifyStreamFpsTier,
  createBrowserStreamMetricsStore,
  getStreamFpsTierBarCount,
  type ResolvedStreamQuality,
} from '../src/ui/stream-transport.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const SAMPLE_PROFILES: readonly PublicBrowserProfile[] = [
  {
    id: 'local-chrome',
    name: '本机 Chrome',
    description: '自动发现',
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
    id: 'qa-chrome',
    name: '隔离 Chrome',
    description: '托管启动',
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

const SAMPLE_NODES: readonly BrowserMeshNodeSummary[] = [
  { nodeId: 'self', displayName: '本机', isSelf: true, health: 'healthy' },
  { nodeId: 'node-studio', displayName: 'Mac Studio', isSelf: false, health: 'healthy' },
]

interface FakeResizeObserverController {
  readonly triggerWidth: (width: number) => void
  readonly restore: () => void
}

function installFakeResizeObserver(initialWidth = 0): FakeResizeObserverController {
  const origRO = globalThis.ResizeObserver
  const callbacks = new Set<ResizeObserverCallback>()
  const targets = new Set<Element>()
  let currentWidth = initialWidth

  class FakeResizeObserver implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {
      callbacks.add(callback)
    }
    observe(target: Element) {
      targets.add(target)
      if (currentWidth > 0) {
        this.callback(
          [{ target, contentRect: { width: currentWidth } as DOMRectReadOnly } as ResizeObserverEntry],
          this,
        )
      }
    }
    unobserve(target: Element) {
      targets.delete(target)
    }
    disconnect() {
      callbacks.delete(this.callback)
    }
  }

  globalThis.ResizeObserver = FakeResizeObserver

  return {
    triggerWidth(width: number) {
      currentWidth = width
      for (const cb of callbacks) {
        const entries = [...targets].map(
          target => ({ target, contentRect: { width } as DOMRectReadOnly }) as ResizeObserverEntry,
        )
        if (entries.length > 0) {
          cb(entries, {} as ResizeObserver)
        }
      }
    },
    restore() {
      globalThis.ResizeObserver = origRO
    },
  }
}

function createToolbarProps(overrides: Partial<BrowserCdpToolbarProps> = {}): BrowserCdpToolbarProps {
  return {
    zh: true,
    nodes: SAMPLE_NODES,
    selectedNodeId: 'self',
    profiles: SAMPLE_PROFILES,
    discovered: [],
    selectedSource: 'profile:local-chrome',
    session: {
      sessionId: 'bs-narrow-1',
      profileName: '本机 Chrome',
      browserVersion: 'Chrome/144.0.0.0',
      mode: 'auto-discover',
      status: 'connected',
      createdAt: new Date().toISOString(),
    },
    urlInput: '',
    mode: 'interact',
    viewportMode: 'fit-pane',
    streamMode: 'auto',
    streamQuality: 'sharp',
    zoomPercent: 100,
    isFullscreen: false,
    historyEntries: [],
    onSelectNode: vi.fn(),
    onSelectSource: vi.fn(),
    onStreamModeChange: vi.fn(),
    onStreamQualityChange: vi.fn(),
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
    onOpenManageAccounts: vi.fn(),
    onOpenManageDevices: vi.fn(),
    onNavigateToSettings: vi.fn(),
    ...overrides,
  }
}

describe('BrowserCdpToolbar narrow-width responsive adaptation & compact FPS/icon stream pill', () => {
  let container: HTMLElement
  let root: Root
  let sharedRuntime: SharedReactRuntime
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    container = document.getElementById('root')!
    sharedRuntime = installSharedReactRuntime(document, { externalStyles: true })
    root = createRoot(container)
  })

  afterEach(async () => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    document.body.innerHTML = ''
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('classifies FPS tiers and resolves responsive toolbar breakpoints with flicker-free hysteresis', () => {
    expect(classifyStreamFpsTier(0)).toBe('idle')
    expect(classifyStreamFpsTier(-5)).toBe('idle')
    expect(classifyStreamFpsTier(Number.NaN)).toBe('idle')
    expect(classifyStreamFpsTier(1)).toBe('low')
    expect(classifyStreamFpsTier(14)).toBe('low')
    expect(classifyStreamFpsTier(15)).toBe('medium')
    expect(classifyStreamFpsTier(39)).toBe('medium')
    expect(classifyStreamFpsTier(40)).toBe('high')
    expect(classifyStreamFpsTier(60)).toBe('high')
    expect(classifyStreamFpsTier(120)).toBe('high')

    expect(getStreamFpsTierBarCount('idle')).toBe(0)
    expect(getStreamFpsTierBarCount('low')).toBe(1)
    expect(getStreamFpsTierBarCount('medium')).toBe(2)
    expect(getStreamFpsTierBarCount('high')).toBe(3)

    // Initial layout resolution
    expect(resolveBrowserToolbarDensity(0)).toBe('wide')
    expect(resolveBrowserToolbarDensity(600)).toBe('wide')
    expect(resolveBrowserToolbarDensity(TOOLBAR_FOLD_INSTANCE_BELOW_PX)).toBe('wide')
    expect(resolveBrowserToolbarDensity(TOOLBAR_FOLD_INSTANCE_BELOW_PX - 1)).toBe('compact')
    expect(resolveBrowserToolbarDensity(TOOLBAR_ICON_STREAM_BELOW_PX)).toBe('compact')
    expect(resolveBrowserToolbarDensity(TOOLBAR_ICON_STREAM_BELOW_PX - 1)).toBe('narrow')

    // Hysteresis prevents jitter when dragging around 500px or 430px
    expect(resolveBrowserToolbarDensity(TOOLBAR_FOLD_INSTANCE_BELOW_PX + 6, 'compact')).toBe('compact')
    expect(resolveBrowserToolbarDensity(TOOLBAR_FOLD_INSTANCE_BELOW_PX + TOOLBAR_HYSTERESIS_PX, 'compact')).toBe('wide')
    expect(resolveBrowserToolbarDensity(TOOLBAR_ICON_STREAM_BELOW_PX + 8, 'narrow')).toBe('narrow')
    expect(resolveBrowserToolbarDensity(TOOLBAR_ICON_STREAM_BELOW_PX + TOOLBAR_HYSTERESIS_PX, 'narrow')).toBe(
      'compact',
    )
    expect(resolveBrowserToolbarDensity(TOOLBAR_FOLD_INSTANCE_BELOW_PX + TOOLBAR_HYSTERESIS_PX, 'narrow')).toBe('wide')
  })

  it('displays numeric-only FPS in full toolbar pill while keeping full fps units in popover header and tooltip', async () => {
    vi.useFakeTimers()
    let now = 1_000
    const metricsStore = createBrowserStreamMetricsStore({ sampleIntervalMs: 1_000, now: () => now })
    metricsStore.setTransport('h264', { qualityMode: 'sharp', resolvedQuality: 'sharp', rttMs: 3 })
    metricsStore.start()
    cleanups.push(() => metricsStore.stop())

    const ro = installFakeResizeObserver(620)
    cleanups.push(() => ro.restore())

    await act(async () => {
      root.render(<BrowserCdpToolbar {...createToolbarProps({ streamMetricsStore: metricsStore })} />)
    })

    await act(async () => {
      metricsStore.recordFrame(56)
      now += 1_000
      vi.advanceTimersByTime(1_000)
    })

    const pill = container.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')!
    expect(pill).not.toBeNull()
    expect(pill.getAttribute('data-stream-density')).toBe('full')
    expect(pill.getAttribute('data-quality-tier')).toBe('sharp')
    expect(pill.getAttribute('data-fps-tier')).toBe('high')
    expect(pill.querySelector('[data-stream-pill-fps="true"]')?.textContent).toBe('56')
    expect(pill.textContent).not.toContain('fps')
    expect(pill.title).toContain('56 fps')
    expect(pill.getAttribute('aria-label')).toContain('56 fps')

    // Popover header retains full "H.264 · 56 fps" unit readout
    await act(async () => {
      pill.click()
    })
    const statusHeader = document.body.querySelector('[data-stream-submenu-status="true"]')
    expect(statusHeader?.textContent).toContain('H.264 · 56 fps')
  })

  it('folds the standalone left [Chrome ●] button out of the toolbar below 500px and surfaces full account/device switching inside [⋮] menu', async () => {
    const ro = installFakeResizeObserver(600)
    cleanups.push(() => ro.restore())

    const onSelectSource = vi.fn()
    const onSelectNode = vi.fn()
    const onOpenManageAccounts = vi.fn()
    const onOpenManageDevices = vi.fn()
    const metricsStore = createBrowserStreamMetricsStore()

    await act(async () => {
      root.render(
        <BrowserCdpToolbar
          {...createToolbarProps({
            streamMetricsStore: metricsStore,
            onSelectSource,
            onSelectNode,
            onOpenManageAccounts,
            onOpenManageDevices,
          })}
        />,
      )
    })

    // Wide (>= 500px): standalone left button present, NOT folded
    const toolbar = container.querySelector<HTMLElement>('.cxb-toolbar')!
    expect(toolbar.getAttribute('data-toolbar-density')).toBe('wide')
    expect(toolbar.getAttribute('data-instance-folded')).toBe('false')
    expect(container.querySelector('[data-action="browser-instance-menu"]')).not.toBeNull()

    // Shrink to compact (468px < 500px): left button folds out of toolbar while stream pill remains full
    await act(async () => {
      ro.triggerWidth(468)
    })
    expect(toolbar.getAttribute('data-toolbar-density')).toBe('compact')
    expect(toolbar.getAttribute('data-instance-folded')).toBe('true')
    expect(toolbar.getAttribute('data-stream-density')).toBe('full')
    expect(container.querySelector('[data-action="browser-instance-menu"]')).toBeNull()

    // Open [⋮] More menu -> folded [Chrome ●] header + Account/Device rows appear at top
    const moreBtn = container.querySelector<HTMLButtonElement>('[data-action="browser-settings-menu"]')!
    await act(async () => {
      moreBtn.click()
    })
    const settingsPopover = document.body.querySelector<HTMLElement>('[data-browser-settings-popover="true"]')!
    expect(settingsPopover).not.toBeNull()
    const foldedSection = settingsPopover.querySelector<HTMLElement>('[data-folded-browser-instance="true"]')!
    expect(foldedSection).not.toBeNull()
    expect(foldedSection.querySelector('[data-toolbar-identity-icon="browser"]')).not.toBeNull()
    expect(foldedSection.querySelector('[data-connection-status="connected"]')).not.toBeNull()

    // Click Account row -> opens left-aligned account submenu with 管理账号 & profile options
    const accountRow = foldedSection.querySelector<HTMLButtonElement>('[data-menu-row="account"]')!
    await act(async () => {
      accountRow.click()
    })
    const accountSubmenu = settingsPopover.querySelector<HTMLElement>('[data-browser-account-submenu="true"]')!
    expect(accountSubmenu).not.toBeNull()
    expect(accountSubmenu.classList.contains('cxb-submenu-panel--left')).toBe(true)
    const qaOption = accountSubmenu.querySelector<HTMLButtonElement>('[data-account-option="profile:qa-chrome"]')!
    await act(async () => {
      qaOption.click()
    })
    expect(onSelectSource).toHaveBeenCalledWith('profile:qa-chrome')
    expect(document.body.querySelector('[data-browser-settings-popover="true"]')).toBeNull()

    // Re-open [⋮] -> open Device submenu and switch device
    await act(async () => {
      moreBtn.click()
    })
    const deviceRow = document.body.querySelector<HTMLButtonElement>(
      '[data-folded-browser-instance="true"] [data-menu-row="device"]',
    )!
    await act(async () => {
      deviceRow.click()
    })
    const deviceSubmenu = document.body.querySelector<HTMLElement>('[data-browser-device-submenu="true"]')!
    expect(deviceSubmenu).not.toBeNull()
    expect(deviceSubmenu.classList.contains('cxb-submenu-panel--left')).toBe(true)
    const studioOption = deviceSubmenu.querySelector<HTMLButtonElement>('[data-device-option="node-studio"]')!
    await act(async () => {
      studioOption.click()
    })
    expect(onSelectNode).toHaveBeenCalledWith('node-studio')

    // Re-open [⋮] -> click 管理账号 inside folded account submenu
    await act(async () => {
      moreBtn.click()
    })
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-folded-browser-instance="true"] [data-menu-row="account"]')!
        .click()
    })
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-action="open-manage-accounts"]')!.click()
    })
    expect(onOpenManageAccounts).toHaveBeenCalledTimes(1)

    // Widen back past hysteresis (>= 516px): standalone left button returns & folded section disappears from [⋮]
    await act(async () => {
      ro.triggerWidth(540)
    })
    expect(toolbar.getAttribute('data-toolbar-density')).toBe('wide')
    expect(toolbar.getAttribute('data-instance-folded')).toBe('false')
    expect(container.querySelector('[data-action="browser-instance-menu"]')).not.toBeNull()

    await act(async () => {
      moreBtn.click()
    })
    expect(document.body.querySelector('[data-folded-browser-instance="true"]')).toBeNull()
  })

  it('collapses stream pill to a 30x30px icon-only button below 430px reflecting both quality tier and FPS tier, and opens the full 2-row segmented popover', async () => {
    vi.useFakeTimers()
    let now = 1_000
    const metricsStore = createBrowserStreamMetricsStore({ sampleIntervalMs: 1_000, now: () => now })
    metricsStore.setTransport('binary', { qualityMode: 'smooth', resolvedQuality: 'smooth', rttMs: 2 })
    metricsStore.start()
    cleanups.push(() => metricsStore.stop())

    const ro = installFakeResizeObserver(380)
    cleanups.push(() => ro.restore())

    const onStreamQualityChange = vi.fn()

    await act(async () => {
      root.render(
        <BrowserCdpToolbar
          {...createToolbarProps({
            streamQuality: 'smooth',
            streamMetricsStore: metricsStore,
            onStreamQualityChange,
          })}
        />,
      )
    })

    const toolbar = container.querySelector<HTMLElement>('.cxb-toolbar')!
    expect(toolbar.getAttribute('data-toolbar-density')).toBe('narrow')
    expect(toolbar.getAttribute('data-instance-folded')).toBe('true')
    expect(toolbar.getAttribute('data-stream-density')).toBe('icon')
    expect(container.querySelector('[data-action="browser-instance-menu"]')).toBeNull()

    const pill = container.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')!
    expect(pill).not.toBeNull()
    expect(pill.getAttribute('data-stream-density')).toBe('icon')
    expect(pill.querySelector('[data-stream-pill-fps="true"]')).toBeNull()
    expect(pill.querySelector('[data-stream-pill-quality]')).toBeNull()
    expect(pill.querySelector('[data-stream-compact-glyph="true"]')).not.toBeNull()

    // Check all 3 quality tiers and all 4 FPS tiers
    const qualityCases: readonly ResolvedStreamQuality[] = ['smooth', 'balanced', 'sharp']
    const fpsCases: ReadonlyArray<readonly [number, 'idle' | 'low' | 'medium' | 'high', number]> = [
      [0, 'idle', 0],
      [8, 'low', 1],
      [28, 'medium', 2],
      [58, 'high', 3],
    ]

    for (const quality of qualityCases) {
      await act(async () => {
        root.render(
          <BrowserCdpToolbar
            {...createToolbarProps({
              streamQuality: quality,
              streamMetricsStore: metricsStore,
              onStreamQualityChange,
            })}
          />,
        )
      })
      expect(pill.getAttribute('data-quality-tier')).toBe(quality)
      expect(pill.querySelector(`[data-stream-compact-quality-icon="${quality}"]`)).not.toBeNull()
    }

    for (const [sampleFps, expectedTier, expectedBars] of fpsCases) {
      await act(async () => {
        if (sampleFps > 0) metricsStore.recordFrame(sampleFps)
        now += 1_000
        vi.advanceTimersByTime(1_000)
      })
      expect(pill.getAttribute('data-fps-tier')).toBe(expectedTier)
      const bars = pill.querySelector<SVGSVGElement>('[data-stream-fps-bars]')!
      expect(bars.getAttribute('data-stream-fps-bars')).toBe(expectedTier)
      expect(bars.getAttribute('data-active-bars')).toBe(String(expectedBars))
      expect(bars.querySelectorAll('[data-bar-active="true"]')).toHaveLength(expectedBars)
      if (sampleFps > 0) {
        expect(pill.title).toContain(`${sampleFps} fps`)
        expect(pill.getAttribute('aria-label')).toContain(`${sampleFps} fps`)
      }
    }

    // Clicking the compact 30x30px icon trigger still opens the full 2-row segmented popover
    await act(async () => {
      pill.click()
    })
    const streamPopover = document.body.querySelector<HTMLElement>('[data-browser-stream-popover="true"]')!
    expect(streamPopover).not.toBeNull()
    expect(streamPopover.querySelectorAll('[data-stream-mode-option]')).toHaveLength(4)
    expect(streamPopover.querySelectorAll('[data-stream-quality-option]')).toHaveLength(4)
    await act(async () => {
      streamPopover.querySelector<HTMLButtonElement>('[data-stream-quality-option="balanced"]')!.click()
    })
    expect(onStreamQualityChange).toHaveBeenCalledWith('balanced')
  })

  it('preserves exact 30x30px geometry and 8px radius on icon-density stream pill even under taller Host button rules', async () => {
    const browserCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')
    const streamPopoverCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-stream-popover.css'), 'utf8')

    const styleEl = document.createElement('style')
    styleEl.textContent = [
      `.manager-content button:not(.cxh-search-clear) {
        min-height: 36px;
        height: 36px;
        padding: 6px 12px;
        border: 1px solid rgb(255, 0, 0);
        border-radius: 999px;
      }`,
      `${browserCss}\n${streamPopoverCss}`
        .replaceAll('var(--cxb-toolbar-control-h, 30px)', '30px')
        .replaceAll('var(--cxb-toolbar-control-h)', '30px')
        .replaceAll('var(--cxb-toolbar-control-radius, 8px)', '8px')
        .replaceAll('var(--cxb-toolbar-control-radius)', '8px'),
    ].join('\n')
    document.head.appendChild(styleEl)
    cleanups.push(() => styleEl.remove())

    const ro = installFakeResizeObserver(360)
    cleanups.push(() => ro.restore())

    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('webrtc', { qualityMode: 'auto', resolvedQuality: 'sharp' })

    container.className = 'manager-content cxb-root'
    await act(async () => {
      root.render(<BrowserCdpToolbar {...createToolbarProps({ streamMetricsStore: metricsStore })} />)
    })

    const urlBar = container.querySelector<HTMLElement>('.cxb-url-input')!
    const moreBtn = container.querySelector<HTMLButtonElement>('[data-action="browser-settings-menu"]')!
    const iconPill = container.querySelector<HTMLButtonElement>(
      '[data-browser-stream-pill="true"][data-stream-density="icon"]',
    )!
    expect(iconPill).not.toBeNull()

    const urlStyle = window.getComputedStyle(urlBar)
    const moreStyle = window.getComputedStyle(moreBtn)
    const pillStyle = window.getComputedStyle(iconPill)

    expect(pillStyle.width).toBe('30px')
    expect(pillStyle.minWidth).toBe('30px')
    expect(pillStyle.height).toBe('30px')
    expect(pillStyle.minHeight).toBe('30px')
    expect(pillStyle.maxHeight).toBe('30px')
    expect(pillStyle.borderRadius).toBe('8px')
    expect(pillStyle.paddingLeft).toBe('0px')
    expect(pillStyle.paddingRight).toBe('0px')
    expect(pillStyle.height).toBe(urlStyle.height)
    expect(pillStyle.height).toBe(moreStyle.height)
    expect(pillStyle.width).toBe(moreStyle.width)
    expect(pillStyle.borderRadius).toBe(moreStyle.borderRadius)
  })

  it('renders non-interactive BrowserStreamFpsPill cleanly in both full and icon densities', async () => {
    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('binary', { qualityMode: 'balanced', resolvedQuality: 'balanced' })

    await act(async () => {
      root.render(
        <BrowserStreamFpsPill metricsStore={metricsStore} qualityPreset="balanced" density="icon" zh />,
      )
    })

    const spanPill = container.querySelector<HTMLElement>('span[data-browser-stream-pill="true"]')!
    expect(spanPill).not.toBeNull()
    expect(spanPill.getAttribute('data-stream-density')).toBe('icon')
    expect(spanPill.getAttribute('data-quality-tier')).toBe('balanced')
    expect(spanPill.getAttribute('data-fps-tier')).toBe('idle')
    expect(spanPill.querySelector('[data-stream-compact-quality-icon="balanced"]')).not.toBeNull()
  })
})

// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserStreamModeMenuPanel } from '../src/ui/BrowserStreamModeMenu.js'
import { createBrowserStreamMetricsStore } from '../src/ui/stream-transport.js'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..')

describe('BrowserStreamModeMenuPanel 2-row horizontal segmented controls', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.restoreAllMocks()
  })

  async function mountPanel(element: React.JSX.Element): Promise<HTMLDivElement> {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })
    await act(async () => {
      root!.render(element)
    })
    return host
  }

  it('renders 2-row horizontal segmented sections in Chinese with live hints, icons, tooltips, and data-action attributes', async () => {
    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('binary', {
      qualityMode: 'auto',
      resolvedQuality: 'sharp',
      rttMs: 2,
      autoReason: 'local-low-latency',
    })
    const onSelectStreamMode = vi.fn()
    const onSelectStreamQuality = vi.fn()

    const host = await mountPanel(
      <BrowserStreamModeMenuPanel
        zh
        streamMode="auto"
        streamQuality="auto"
        metricsStore={metricsStore}
        onSelectStreamMode={onSelectStreamMode}
        onSelectStreamQuality={onSelectStreamQuality}
      />,
    )

    // Top status summary remains intact
    const status = host.querySelector('[data-stream-submenu-status="true"]')
    expect(status?.textContent).toContain('极速逐帧流')
    expect(status?.textContent).toContain('自动 · 本机极速低延迟')
    expect(host.querySelector('[data-stream-quality-status="true"]')?.textContent).toBe('自动画质 · 当前高清 · 2ms')

    // Section 1: 串流方案 (Row 1 header + Row 2 4-button horizontal radiogroup)
    const modeSection = host.querySelector<HTMLElement>('[data-stream-section="mode"]')
    expect(modeSection).not.toBeNull()
    expect(modeSection!.querySelector('.cxb-stream-section-title')?.textContent).toBe('串流方案')
    expect(modeSection!.querySelector('[data-stream-mode-hint="true"]')?.textContent).toBe('极速逐帧流')

    const modeGroup = modeSection!.querySelector<HTMLElement>('[role="radiogroup"][data-stream-segment-group="mode"]')
    expect(modeGroup).not.toBeNull()
    const modeButtons = Array.from(modeGroup!.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
    expect(modeButtons.map(b => b.textContent)).toEqual(['自动', 'WebRTC', 'H.264', '逐帧'])
    expect(modeButtons.map(b => b.title)).toEqual([
      '自动选择最佳串流方案',
      'WebRTC (60fps)',
      'H.264 视频流',
      '极速逐帧流',
    ])
    expect(modeButtons.map(b => b.getAttribute('data-action'))).toEqual([
      'stream-mode-auto',
      'stream-mode-webrtc',
      'stream-mode-h264',
      'stream-mode-binary',
    ])
    expect(modeButtons[0]!.getAttribute('aria-checked')).toBe('true')
    expect(modeButtons[0]!.getAttribute('data-active')).toBe('true')
    expect(modeButtons[1]!.getAttribute('aria-checked')).toBe('false')
    expect(modeButtons[1]!.getAttribute('data-active')).toBe('false')

    // Section 2: 画质档位 (Row 1 header + Row 2 4-button horizontal radiogroup)
    const qualitySection = host.querySelector<HTMLElement>('[data-stream-section="quality"]')
    expect(qualitySection).not.toBeNull()
    expect(qualitySection!.querySelector('.cxb-stream-section-title')?.textContent).toBe('画质档位')
    expect(qualitySection!.querySelector('[data-stream-quality-hint="true"]')?.textContent).toBe('高清 · 2x · 8M · 2ms')

    const qualityGroup = qualitySection!.querySelector<HTMLElement>(
      '[role="radiogroup"][data-stream-segment-group="quality"]',
    )
    expect(qualityGroup).not.toBeNull()
    const qualityButtons = Array.from(qualityGroup!.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
    expect(qualityButtons.map(b => b.textContent)).toEqual(['自动', '流畅', '均衡', '高清'])
    expect(qualityButtons.map(b => b.title)).toEqual([
      '自动画质（根据网络延迟动态调节）',
      '极速流畅 · 1x · 2M',
      '均衡 · 1.5x · 4M',
      '高清 · 2x · 8M',
    ])
    expect(qualityButtons.map(b => b.getAttribute('data-action'))).toEqual([
      'stream-quality-auto',
      'stream-quality-smooth',
      'stream-quality-balanced',
      'stream-quality-sharp',
    ])
    expect(qualityButtons[0]!.getAttribute('aria-checked')).toBe('true')
    expect(qualityButtons[0]!.getAttribute('data-active')).toBe('true')

    // Clicking horizontal segment buttons triggers handlers with exact values
    await act(async () => {
      modeButtons[2]!.click()
      qualityButtons[3]!.click()
    })
    expect(onSelectStreamMode).toHaveBeenCalledWith('h264')
    expect(onSelectStreamQuality).toHaveBeenCalledWith('sharp')
  })

  it('renders concise English labels and manual section hints cleanly without overflow', async () => {
    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('h264', { qualityMode: 'balanced', resolvedQuality: 'balanced' })

    const host = await mountPanel(
      <BrowserStreamModeMenuPanel
        zh={false}
        streamMode="h264"
        streamQuality="balanced"
        metricsStore={metricsStore}
        onSelectStreamMode={() => {}}
        onSelectStreamQuality={() => {}}
      />,
    )

    expect(host.querySelector('[data-stream-mode-hint="true"]')?.textContent).toBe('H.264 Video')
    expect(host.querySelector('[data-stream-quality-hint="true"]')?.textContent).toBe('1.5x · 4M')
    expect(host.querySelector('[data-stream-auto-quality-detail="true"]')).toBeNull()

    const modeLabels = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-stream-mode-option]')).map(
      b => b.textContent,
    )
    const qualityLabels = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-stream-quality-option]')).map(
      b => b.textContent,
    )
    expect(modeLabels).toEqual(['Auto', 'WebRTC', 'H.264', 'Frames'])
    expect(qualityLabels).toEqual(['Auto', 'Smooth', 'Balanced', 'Sharp'])
  })

  it('supports Left/Right/Home/End keyboard navigation across buttons in each horizontal radiogroup', async () => {
    const host = await mountPanel(
      <BrowserStreamModeMenuPanel
        zh
        streamMode="auto"
        streamQuality="auto"
        onSelectStreamMode={() => {}}
        onSelectStreamQuality={() => {}}
      />,
    )

    const modeButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-stream-mode-option]'))
    modeButtons[0]!.focus()
    expect(document.activeElement).toBe(modeButtons[0])

    await act(async () => {
      modeButtons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(document.activeElement).toBe(modeButtons[1])

    await act(async () => {
      modeButtons[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    expect(document.activeElement).toBe(modeButtons[3])

    await act(async () => {
      modeButtons[3]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(document.activeElement).toBe(modeButtons[0])

    await act(async () => {
      modeButtons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(document.activeElement).toBe(modeButtons[3])

    await act(async () => {
      modeButtons[3]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    expect(document.activeElement).toBe(modeButtons[0])
  })

  it('matches Tabs sidebar segmented-control visual tokens and 4-column grid geometry in CSS', () => {
    const popoverCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-stream-popover.css'), 'utf8')
    const sidebarCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-sidebar.css'), 'utf8')

    // Track shares identical padding, radius, background, and border language with .cxb-sidebar-mode-pills
    expect(sidebarCss).toContain('border-radius: 7px;')
    expect(popoverCss).toMatch(/\.cxb-stream-menu\s*\{[^}]*width:\s*316px;/su)
    expect(popoverCss).toMatch(
      /\.cxb-stream-segment-track\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);[^}]*padding:\s*2px;[^}]*border-radius:\s*7px;[^}]*background:\s*color-mix\(in srgb,\s*var\(--cx-text,\s*currentColor\)\s*6%,\s*transparent\);/su,
    )
    expect(popoverCss).toMatch(
      /\.cxb-stream-segment-btn\[data-active="true"\]\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--cx-text,\s*currentColor\)\s*14%,\s*transparent\);[^}]*color:\s*var\(--cx-text,\s*currentColor\);/su,
    )
    expect(popoverCss).toContain('@media (prefers-reduced-motion: reduce)')
  })
})

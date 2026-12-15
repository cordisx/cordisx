import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computeCanvasViewportRect,
  formatAxBadge,
  formatAxDomSnippet,
  formatAxTargetLabel,
  hitTestAxNodes,
  mapScreenshotBoxToStage,
  mapStagePointToScreenshot,
  normalizeAxBounds,
  parseCuaAxNodes,
  parseCuaWindowState,
} from '../src/ax-hit-test.js'
import { createAdaptiveFramePoller } from '../src/cua-pane-client.js'

describe('AX-tree parser, coordinate normalization & spatial hit-testing', () => {
  it('normalizes screen-absolute AX bounds relative to window origin and HiDPI screenshot scale', () => {
    const payload = {
      window_bounds: { x: 100, y: 50, width: 800, height: 600 },
      screenshot_width: 1600,
      screenshot_height: 1200,
      screenshot_scale_factor: 2,
      screenshot_base64:
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
      elements: [
        {
          element_index: 1,
          role: 'AXGroup',
          title: 'Toolbar',
          depth: 1,
          frame: { x: 100, y: 50, w: 800, h: 48 },
        },
        {
          element_index: 14,
          role: 'AXButton',
          label: '发送消息',
          depth: 3,
          parent_index: 1,
          frame: { x: 760, y: 60, w: 110, h: 30 },
        },
        {
          // Virtualized off-viewport / collapsed 1x1 row must be ignored
          element_index: 99,
          role: 'AXRow',
          label: 'Offscreen',
          depth: 4,
          frame: { x: 120, y: 900, w: 100, h: 1 },
        },
      ],
    }

    const snap = parseCuaWindowState(payload, { pid: 844, windowId: 10725, nowMs: 12345 })
    expect(snap.screenshotWidth).toBe(1600)
    expect(snap.screenshotHeight).toBe(1200)
    expect(snap.screenshotDataUrl).toMatch(/^data:image\/png;base64,/u)
    expect(snap.nodes).toHaveLength(2)

    const button = snap.nodes.find(n => n.elementIndex === 14)!
    expect(button.title).toBe('发送消息')
    // (760 - 100) * 2 = 1320, (60 - 50) * 2 = 20, 110 * 2 = 220, 30 * 2 = 60
    expect(button.normalizedBounds).toEqual({ x: 1320, y: 20, width: 220, height: 60 })
    expect(formatAxBadge(button)).toBe('AXButton · 发送消息 · #14 · 220×60')
    expect(formatAxTargetLabel(button)).toBe('AXButton "发送消息" (#14)')
    expect(formatAxDomSnippet(button)).toBe('<AXButton index="14" title="发送消息" />')

    // Hit-test inside button returns deepest enclosing node (#14, not #1)
    const hit = hitTestAxNodes(snap.nodes, 1380, 45)
    expect(hit?.elementIndex).toBe(14)

    // Hit-test inside toolbar outside button returns #1
    const toolbarHit = hitTestAxNodes(snap.nodes, 200, 45)
    expect(toolbarHit?.elementIndex).toBe(1)

    // Exact edge bounds hit-test
    expect(hitTestAxNodes(snap.nodes, 1320, 20)?.elementIndex).toBe(14)
    expect(hitTestAxNodes(snap.nodes, 1540, 80)?.elementIndex).toBe(14)
    expect(hitTestAxNodes(snap.nodes, 1541, 80)?.elementIndex).toBe(1)
  })

  it('parses nested AX trees and breaks same-depth ties by smallest bounding box area', () => {
    const nested = {
      tree: {
        element_index: 0,
        role: 'AXWindow',
        title: 'Feishu',
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        children: [
          {
            element_index: 2,
            role: 'AXScrollArea',
            title: 'Messages',
            bounds: { x: 200, y: 60, width: 780, height: 560 },
            children: [
              {
                element_index: 5,
                role: 'AXGroup',
                title: 'MessageCard',
                bounds: { x: 240, y: 120, width: 500, height: 120 },
              },
              {
                element_index: 6,
                role: 'AXButton',
                title: '回复',
                value: 'Reply',
                bounds: { x: 640, y: 190, width: 80, height: 32 },
              },
            ],
          },
        ],
      },
    }

    const nodes = parseCuaAxNodes(nested, { screenshotWidth: 1000, screenshotHeight: 700 })
    expect(nodes).toHaveLength(4)
    // Both #5 and #6 are depth 2 and contain (660, 200); smaller area (#6) must win!
    const hit = hitTestAxNodes(nodes, 660, 200)
    expect(hit?.elementIndex).toBe(6)
    expect(hit?.depth).toBe(2)
    expect(hit?.parentIndex).toBe(2)
    expect(formatAxDomSnippet(hit!)).toBe('<AXButton index="6" title="回复" value="Reply" />')
  })

  it('falls back to parsing tree_markdown frame coordinates and clamps edge boxes cleanly', () => {
    const mdPayload = {
      tree_markdown: [
        '[0] AXWindow "Notes" (x=0, y=0, w=800, h=600)',
        '  [3] AXTextField "Search" frame=(20, 12, 240, 28)',
      ].join('\n'),
    }
    const nodes = parseCuaAxNodes(mdPayload, { screenshotWidth: 800, screenshotHeight: 600 })
    expect(nodes).toHaveLength(2)
    expect(hitTestAxNodes(nodes, 50, 20)?.elementIndex).toBe(3)

    // Clamping partial overflow at viewport right/bottom edge
    const clamped = normalizeAxBounds(
      { x: 750, y: 580, width: 100, height: 60 },
      { screenshotWidth: 800, screenshotHeight: 600 },
    )
    expect(clamped).toEqual({ x: 750, y: 580, width: 50, height: 20 })

    // Completely off-screen box returns undefined
    expect(
      normalizeAxBounds({ x: 900, y: 700, width: 50, height: 50 }, { screenshotWidth: 800, screenshotHeight: 600 }),
    ).toBeUndefined()
  })

  it('maps aspect-fit canvas coordinates cleanly for letterboxed and pillarboxed stages', () => {
    // 1600x800 (2:1) image inside 800x600 stage -> letterboxed vertically: render 800x400 at offsetY=100, scale=0.5
    const vp = computeCanvasViewportRect(800, 600, 1600, 800)
    expect(vp).toEqual({ offsetX: 0, offsetY: 100, renderWidth: 800, renderHeight: 400, scale: 0.5 })

    // Point inside image maps cleanly
    const inside = mapStagePointToScreenshot(200, 200, vp, 1600, 800)
    expect(inside).toEqual({ x: 400, y: 200, inside: true })

    // Point in top letterbox bar reports inside=false and clamps y to 0
    const outside = mapStagePointToScreenshot(200, 20, vp, 1600, 800)
    expect(outside).toEqual({ x: 400, y: 0, inside: false })

    // Round-trip screenshot box -> stage box
    const stageBox = mapScreenshotBoxToStage({ x: 400, y: 200, width: 120, height: 40 }, vp)
    expect(stageBox).toEqual({ x: 200, y: 200, width: 60, height: 20 })
  })
})

describe('Adaptive frame polling lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts in fast burst cadence, relaxes to idle, bursts on interaction, and pauses on hidden/inactive', async () => {
    let visibilityState: DocumentVisibilityState = 'visible'
    const listeners = new Set<() => void>()
    const fakeDoc = {
      get visibilityState() {
        return visibilityState
      },
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === 'function') listeners.add(cb as () => void)
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === 'function') listeners.delete(cb as () => void)
      },
    }

    const ticks: number[] = []
    const poller = createAdaptiveFramePoller({
      burstIntervalMs: 500,
      idleIntervalMs: 2500,
      burstTicks: 2,
      doc: fakeDoc,
      onTick: () => {
        ticks.push(Date.now())
      },
    })

    poller.start()
    await Promise.resolve()
    // Initial immediate tick (1st burst tick consumed; 1 burst tick left -> 500ms)
    expect(ticks).toHaveLength(1)
    expect(poller.getCurrentIntervalMs()).toBe(500)

    await vi.advanceTimersByTimeAsync(500)
    // 2nd burst tick fires -> burst exhausted, relaxes to 2500ms idle cadence
    expect(ticks).toHaveLength(2)
    expect(poller.getCurrentIntervalMs()).toBe(2500)

    // Still idle at +1000ms (no extra tick yet)
    await vi.advanceTimersByTimeAsync(1000)
    expect(ticks).toHaveLength(2)

    // Fires at +2500ms total
    await vi.advanceTimersByTimeAsync(1500)
    expect(ticks).toHaveLength(3)

    // Hide document -> pauses polling completely
    visibilityState = 'hidden'
    for (const fn of listeners) fn()
    expect(poller.isPaused()).toBe(true)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(ticks).toHaveLength(3)

    // Become visible again -> immediate fresh burst tick
    visibilityState = 'visible'
    for (const fn of listeners) fn()
    await Promise.resolve()
    expect(poller.isPaused()).toBe(false)
    expect(ticks).toHaveLength(4)
    expect(poller.getCurrentIntervalMs()).toBe(500)

    // Pane becomes inactive -> pauses polling
    poller.setActive(false)
    expect(poller.isPaused()).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ticks).toHaveLength(4)

    // Pane reactivated + triggerBurst -> resumes immediately
    poller.setActive(true)
    await Promise.resolve()
    expect(ticks).toHaveLength(5)

    poller.triggerBurst(true)
    await Promise.resolve()
    expect(ticks).toHaveLength(6)
    expect(poller.getCurrentIntervalMs()).toBe(500)

    poller.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ticks).toHaveLength(6)
  })
})

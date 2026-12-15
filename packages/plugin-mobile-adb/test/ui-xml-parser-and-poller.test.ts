import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdaptiveFramePoller } from '../src/mobile-adb-client.js'
import {
  computePhoneViewportRect,
  formatAndroidWidgetBadge,
  formatAndroidWidgetSelector,
  formatAndroidWidgetSnippet,
  formatAndroidWidgetTargetLabel,
  hitTestAndroidUiNodes,
  mapDeviceBoxToStage,
  mapStagePointToDevice,
  parseAndroidBounds,
  parseAndroidUiXml,
} from '../src/ui-xml-parser.js'

const NESTED_ANDROID_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="android:id/content" class="android.widget.FrameLayout" package="com.demo.shop" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
    <node index="0" text="" resource-id="com.demo.shop:id/card_container" class="android.widget.LinearLayout" package="com.demo.shop" content-desc="" clickable="true" enabled="true" bounds="[48,320][1032,760]">
      <node index="0" text="春季新品 &amp; 优惠" resource-id="com.demo.shop:id/card_title" class="android.widget.TextView" package="com.demo.shop" content-desc="" clickable="false" enabled="true" bounds="[84,360][680,440]" />
      <node index="1" text="立即购买" resource-id="com.demo.shop:id/btn_buy" class="android.widget.Button" package="com.demo.shop" content-desc="Buy Now" clickable="true" enabled="true" bounds="[720,620][996,720]" />
      <node index="2" text="" resource-id="com.demo.shop:id/btn_overlay" class="android.view.View" package="com.demo.shop" content-desc="" clickable="false" enabled="true" bounds="[700,600][1010,740]" />
    </node>
  </node>
</hierarchy>
UI hierchary dumped to: /dev/tty`

afterEach(() => {
  vi.useRealTimers()
})

describe('Android uiautomator XML parser & spatial hit-tester', () => {
  it('parses bounds="[x1,y1][x2,y2]" cleanly and rejects malformed strings', () => {
    expect(parseAndroidBounds('[720,620][996,720]')).toEqual({ x: 720, y: 620, width: 276, height: 100 })
    expect(parseAndroidBounds('invalid')).toBeUndefined()
    expect(parseAndroidBounds(undefined)).toBeUndefined()
  })

  it('parses nested uiautomator XML hierarchies with entity unescaping and exact depths', () => {
    const nodes = parseAndroidUiXml(NESTED_ANDROID_XML)
    expect(nodes).toHaveLength(5)
    expect(nodes[0]?.depth).toBe(0)
    expect(nodes[1]?.depth).toBe(1)
    expect(nodes[2]?.depth).toBe(2)
    expect(nodes[2]?.text).toBe('春季新品 & 优惠')
    expect(nodes[3]).toMatchObject({
      className: 'android.widget.Button',
      resourceId: 'com.demo.shop:id/btn_buy',
      text: '立即购买',
      contentDesc: 'Buy Now',
      clickable: true,
      depth: 2,
      bounds: { x: 720, y: 620, width: 276, height: 100 },
    })
  })

  it('hit-tests deepest matching widget with smallest-area tie-breaking', () => {
    const nodes = parseAndroidUiXml(NESTED_ANDROID_XML)

    // Inside both btn_buy (depth=2, area=27600) and btn_overlay (depth=2, area=43400) -> picks smaller btn_buy!
    const buyHit = hitTestAndroidUiNodes(nodes, 800, 670)
    expect(buyHit?.resourceId).toBe('com.demo.shop:id/btn_buy')

    // Inside card_title (depth=2) -> beats card_container (depth=1) and root (depth=0)
    const titleHit = hitTestAndroidUiNodes(nodes, 200, 400)
    expect(titleHit?.resourceId).toBe('com.demo.shop:id/card_title')

    // Inside card_container only -> returns card_container
    const cardHit = hitTestAndroidUiNodes(nodes, 120, 650)
    expect(cardHit?.resourceId).toBe('com.demo.shop:id/card_container')

    // Outside device bounds -> undefined
    expect(hitTestAndroidUiNodes(nodes, 5000, 5000)).toBeUndefined()
  })

  it('formats widget selector, hover badge, target label, and XML snippet', () => {
    const nodes = parseAndroidUiXml(NESTED_ANDROID_XML)
    const btn = nodes[3]!
    expect(formatAndroidWidgetSelector(btn)).toBe('Button#com.demo.shop:id/btn_buy')
    expect(formatAndroidWidgetBadge(btn)).toBe('Button · id/btn_buy · 276×100')
    expect(formatAndroidWidgetTargetLabel(btn)).toBe('Button "立即购买"')
    expect(formatAndroidWidgetSnippet(btn)).toContain('resource-id="com.demo.shop:id/btn_buy"')
    expect(formatAndroidWidgetSnippet(btn)).toContain('bounds="[720,620][996,720]"')
  })

  it('maps phone aspect-fit coordinates cleanly between stage and Android device space', () => {
    const rect = computePhoneViewportRect(480, 640, 1080, 2400, 20)
    expect(rect.renderHeight).toBeCloseTo(600, 1)
    expect(rect.renderWidth).toBeCloseTo(270, 1)
    expect(rect.offsetX).toBeCloseTo(105, 1)
    expect(rect.offsetY).toBeCloseTo(20, 1)

    const mapped = mapStagePointToDevice(
      rect.offsetX + rect.renderWidth / 2,
      rect.offsetY + rect.renderHeight / 2,
      rect,
      1080,
      2400,
    )
    expect(mapped).toEqual({ x: 540, y: 1200, inside: true })

    const box = mapDeviceBoxToStage({ x: 720, y: 620, width: 276, height: 100 }, rect)
    expect(box.x).toBeGreaterThan(rect.offsetX)
    expect(box.width).toBeGreaterThan(50)
  })
})

describe('createAdaptiveFramePoller', () => {
  it('runs ~600ms burst ticks, relaxes to ~2500ms idle, and auto-pauses on hidden document', async () => {
    vi.useFakeTimers()
    let ticks = 0
    let visibilityState: DocumentVisibilityState = 'visible'
    const listeners = new Set<() => void>()
    const fakeDoc = {
      get visibilityState() {
        return visibilityState
      },
      addEventListener: (_type: string, cb: () => void) => {
        listeners.add(cb)
      },
      removeEventListener: (_type: string, cb: () => void) => {
        listeners.delete(cb)
      },
    }

    const poller = createAdaptiveFramePoller({
      burstIntervalMs: 600,
      idleIntervalMs: 2500,
      burstTicks: 2,
      doc: fakeDoc,
      onTick: () => {
        ticks += 1
      },
    })

    poller.start()
    expect(ticks).toBe(1)
    expect(poller.getCurrentIntervalMs()).toBe(600)

    await vi.advanceTimersByTimeAsync(600)
    expect(ticks).toBe(2)
    expect(poller.getCurrentIntervalMs()).toBe(2500)

    await vi.advanceTimersByTimeAsync(2400)
    expect(ticks).toBe(2)
    await vi.advanceTimersByTimeAsync(100)
    expect(ticks).toBe(3)

    // Hide tab -> pauses polling
    visibilityState = 'hidden'
    for (const cb of listeners) cb()
    expect(poller.isPaused()).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ticks).toBe(3)

    // Become visible -> immediate resume burst
    visibilityState = 'visible'
    for (const cb of listeners) cb()
    expect(poller.isPaused()).toBe(false)
    expect(ticks).toBe(4)

    poller.stop()
  })
})

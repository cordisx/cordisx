// @vitest-environment jsdom
import React, { act, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import { encodeBinaryScreencastFrame } from '../src/index.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import {
  BROWSER_STREAM_QUALITY_STORAGE_KEY,
  loadBrowserStreamQuality,
  saveBrowserStreamQuality,
} from '../src/ui/stream-transport.js'

describe('Adaptive auto quality UI popover, toolbar button & zero-rerender netPing/netPong', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('defaults fresh storage to auto while preserving saved manual presets', () => {
    window.localStorage.clear()
    expect(loadBrowserStreamQuality()).toBe('auto')

    saveBrowserStreamQuality('smooth')
    expect(window.localStorage.getItem(BROWSER_STREAM_QUALITY_STORAGE_KEY)).toBe('smooth')
    expect(loadBrowserStreamQuality()).toBe('smooth')

    saveBrowserStreamQuality('auto')
    expect(loadBrowserStreamQuality()).toBe('auto')

    window.localStorage.setItem(BROWSER_STREAM_QUALITY_STORAGE_KEY, 'invalid-tier')
    expect(loadBrowserStreamQuality()).toBe('auto')
  })

  it('lists 自动 first in anchored popover, shows resolved tier + RTT, replies netPong with zero React re-renders, and updates toolbar cleanly', async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const runtimeHandle = installSharedReactRuntime(document, { externalStyles: true })
    cleanups.push(async () => {
      runtimeHandle.dispose()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })
    window.localStorage.clear()

    const sentWsMessages: string[] = []
    let openedWsUrl = ''
    let latestFakeWs: {
      readyState: number
      binaryType: string
      onopen: (() => void) | null
      onmessage: ((ev: { data: unknown }) => void) | null
      onclose: (() => void) | null
      onerror: (() => void) | null
      send: (data: string) => void
      close: () => void
    } | null = null

    const origWs = globalThis.WebSocket
    class FakeBrowserWebSocket {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'arraybuffer'
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(public readonly url: string) {
        openedWsUrl = url
        latestFakeWs = this
        queueMicrotask(() => this.onopen?.())
      }
      send(data: string) {
        sentWsMessages.push(data)
      }
      close() {
        this.readyState = 3
      }
    }
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeBrowserWebSocket
    const origCreateImageBitmap = globalThis.createImageBitmap
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(async () => ({
      width: 1280,
      height: 800,
      close: vi.fn(),
    }))
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext

    cleanups.push(async () => {
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs
      ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap
      HTMLCanvasElement.prototype.getContext = origGetContext
    })

    const api: BrowserCdpApiClient = {
      listProfiles: async () => ({
        profiles: [],
        lockedIds: [],
        canManagePlatform: false,
        canLaunchPrivileged: false,
        canManageProfiles: true,
        canComment: true,
        canInteract: true,
        meshAttached: false,
      }),
      saveProfile: async () => {
        throw new Error('unused')
      },
      deleteProfile: async () => {},
      setProfileLock: async () => {},
      discoverLocal: async () => [],
      listSessions: async () => [],
      startSession: async () => {
        throw new Error('unused')
      },
      stopSession: async () => {},
      listTargets: async () => [],
      createTarget: async () => [],
      activateTarget: async () => [],
      closeTarget: async () => [],
      navigate: async () => ({}),
      setViewport: async () => {},
      inspectPoint: async () => {
        throw new Error('unused')
      },
      captureScreenshot: async () => {
        throw new Error('unused')
      },
      interact: async () => {},
      buildStreamWsUrl: (sid, opts) =>
        `ws://127.0.0.1/api/browser-cdp/stream?sessionId=${sid}&transport=${opts?.transport ?? 'auto'}&quality=${
          opts?.quality ?? 'auto'
        }&dpr=${opts?.dpr ?? 1}`,
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
    })

    let paneRenders = 0
    await act(async () => {
      root!.render(
        <Profiler
          id="browser-cdp-pane-auto-quality"
          onRender={() => {
            paneRenders += 1
          }}
        >
          <BrowserCdpPane
            apiClient={api}
            disableEffectsStream
            initialSession={{
              sessionId: 'bs-auto-q-ui',
              profileName: 'Local Chrome',
              mode: 'auto-discover',
              status: 'connected',
              activeTargetId: 't-1',
              activeUrl: 'https://example.com',
              createdAt: new Date().toISOString(),
            }}
            context={{
              pane: {
                paneId: 'pane-auto-q',
                type: 'browser-cdp',
                title: 'Browser',
                params: {},
                scope: 'conversation',
              },
              activeConversationId: 'conv-1',
              locale: 'zh-CN',
              updatePane: () => {},
              closePane: () => {},
              submitReviewComment: async () => {},
            }}
          />
        </Profiler>,
      )
    })

    // Fresh user connects with quality=auto!
    expect(openedWsUrl).toContain('quality=auto')

    // Settle initial streaming state
    const frame1 = encodeBinaryScreencastFrame({
      seq: 1,
      deviceWidth: 1280,
      deviceHeight: 800,
      pageScaleFactor: 1,
      format: 'jpeg',
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
    })
    await act(async () => {
      latestFakeWs!.onmessage?.({
        data: JSON.stringify({
          type: 'transport',
          activeTransport: 'binary',
          requestedTransport: 'auto',
          qualityMode: 'auto',
          resolvedQuality: 'balanced',
          autoReason: 'local-low-latency',
        }),
      })
      latestFakeWs!.onmessage?.({ data: frame1.buffer })
      await new Promise(r => setTimeout(r, 20))
    })

    const pill = host.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')
    expect(pill).not.toBeNull()
    expect(pill!.getAttribute('data-stream-quality-mode')).toBe('auto')
    expect(pill!.querySelector('[data-stream-pill-quality="balanced"]')?.textContent).toBe('均衡')
    expect(pill!.title).toContain('自动画质 · 探测中…')

    // Open anchored popover BEFORE first pong -> 自动 is FIRST and shows 探测中…
    await act(async () => {
      pill!.click()
    })
    const qualityOptions = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-stream-quality-option]'),
    )
    expect(qualityOptions.map(el => el.getAttribute('data-stream-quality-option'))).toEqual([
      'auto',
      'smooth',
      'balanced',
      'sharp',
    ])
    expect(qualityOptions[0]!.getAttribute('data-selected')).toBe('true')
    expect(qualityOptions[0]!.getAttribute('data-active')).toBe('true')
    expect(document.querySelector('[data-stream-auto-quality-detail="true"]')?.textContent).toBe('探测中…')

    // Close popover to measure BrowserCdpPane re-renders on netPing + streamState
    await act(async () => {
      pill!.click()
    })
    const rendersBeforeProbes = paneRenders
    sentWsMessages.length = 0

    // 1. Receive 5 netPing probes -> replies netPong directly in socket.onmessage with ZERO React re-renders!
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        const ts = 1_700_000_000_000 + i
        latestFakeWs!.onmessage?.({ data: JSON.stringify({ type: 'netPing', ts }) })
      }
    })
    expect(sentWsMessages).toHaveLength(5)
    expect(sentWsMessages[0]).toBe(JSON.stringify({ type: 'netPong', ts: 1_700_000_000_000 }))
    expect(paneRenders).toBe(rendersBeforeProbes)

    // 2. Receive 20 rapid binary frames -> ZERO React re-renders!
    await act(async () => {
      for (let seq = 2; seq <= 21; seq += 1) {
        const pkt = encodeBinaryScreencastFrame({
          seq,
          deviceWidth: 1280,
          deviceHeight: 800,
          pageScaleFactor: 1,
          format: 'jpeg',
          data: Buffer.from([0xff, 0xd8, seq & 0xff, 0xff, 0xd9]).toString('base64'),
        })
        latestFakeWs!.onmessage?.({ data: pkt.buffer })
      }
      await new Promise(r => setTimeout(r, 30))
    })
    expect(paneRenders).toBe(rendersBeforeProbes)

    // 3. Receive streamState with sharp + 4ms -> updates isolated toolbar pill cleanly (and duplicate state triggers 0 commits!)
    await act(async () => {
      latestFakeWs!.onmessage?.({
        data: JSON.stringify({
          type: 'streamState',
          activeTransport: 'binary',
          qualityMode: 'auto',
          resolvedQuality: 'sharp',
          rttMs: 4,
        }),
      })
    })
    expect(pill!.querySelector('[data-stream-pill-quality="sharp"]')?.textContent).toBe('高清')
    expect(pill!.title).toContain('自动画质 · 当前高清 · 4ms')
    expect(pill!.getAttribute('aria-label')).toContain('自动画质 · 当前高清 · 4ms')

    const rendersAfterStateUpdate = paneRenders
    await act(async () => {
      latestFakeWs!.onmessage?.({
        data: JSON.stringify({
          type: 'streamState',
          activeTransport: 'binary',
          qualityMode: 'auto',
          resolvedQuality: 'sharp',
          rttMs: 4,
        }),
      })
    })
    expect(paneRenders).toBe(rendersAfterStateUpdate)

    // 3. Re-open anchored popover -> quality section header shows `高清 · 2x · 8M · 4ms` and status header shows `自动画质 · 当前高清 · 4ms`
    await act(async () => {
      pill!.click()
    })
    const autoRow = document.querySelector<HTMLButtonElement>('[data-stream-quality-option="auto"]')
    expect(autoRow!.getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('[data-stream-auto-quality-detail="true"]')?.textContent).toBe('高清 · 2x · 8M · 4ms')
    const statusHeader = document.querySelector<HTMLElement>('[data-stream-quality-status="true"]')
    expect(statusHeader?.textContent).toBe('自动画质 · 当前高清 · 4ms')

    // 4. Switch to manual smooth, then back to auto
    const smoothRow = document.querySelector<HTMLButtonElement>('[data-stream-quality-option="smooth"]')
    await act(async () => {
      smoothRow!.click()
    })
    expect(loadBrowserStreamQuality()).toBe('smooth')
    expect(sentWsMessages.some(m => m.includes('"setQuality"') && m.includes('"smooth"'))).toBe(true)
    expect(pill!.querySelector('[data-stream-pill-quality="smooth"]')?.textContent).toBe('极速')

    await act(async () => {
      pill!.click()
    })
    const autoRowAgain = document.querySelector<HTMLButtonElement>('[data-stream-quality-option="auto"]')
    await act(async () => {
      autoRowAgain!.click()
    })
    expect(loadBrowserStreamQuality()).toBe('auto')
    expect(sentWsMessages.some(m => m.includes('"setQuality"') && m.includes('"auto"'))).toBe(true)
  })
})

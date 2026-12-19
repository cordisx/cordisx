// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import { attachBrowserCdpWebSocket, BrowserCdpSessionService } from '../src/index.js'
import type { CdpTargetInfo } from '../src/types.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpNewTabView } from '../src/ui/BrowserCdpInteractBar.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import { BrowserCdpToolbar } from '../src/ui/BrowserCdpToolbar.js'
import { BrowserInlineImeProxy } from '../src/ui/BrowserInlineImeProxy.js'
import { BrowserPagesSidebar } from '../src/ui/BrowserPagesSidebar.js'
import { BrowserStreamModeMenuPanel } from '../src/ui/BrowserStreamModeMenu.js'
import { createBrowserStreamMetricsStore } from '../src/ui/stream-transport.js'

const PACKAGES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const FULL_POLICY = { isAdmin: true, can: () => true }

interface MockTargetRecord {
  targetId: string
  type: string
  title: string
  url: string
}

async function createCloseTargetMockCdp(options: {
  readonly initialTargets: readonly MockTargetRecord[]
  readonly failCloseTargetIds?: readonly string[]
  readonly delayedRemoveIds?: readonly string[]
}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: Array<{
    readonly method: string
    readonly params: Record<string, unknown>
    readonly sessionId?: string | undefined
  }> = []
  let activeSocket: WebSocket | undefined
  let targets: MockTargetRecord[] = [...options.initialTargets]
  const failSet = new Set(options.failCloseTargetIds ?? [])
  const delayPending = new Set(options.delayedRemoveIds ?? [])
  const cdpSessionToTarget = new Map<string, string>()

  wss.on('connection', ws => {
    activeSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      calls.push({ method: msg.method, params: msg.params ?? {}, sessionId: msg.sessionId })
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))

      if (msg.method === 'Target.getTargets') {
        return reply({ targetInfos: targets })
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'unknown')
        const sid = `cdp-sess-${tid}`
        cdpSessionToTarget.set(sid, tid)
        return reply({ sessionId: sid })
      }
      if (msg.method === 'Target.closeTarget') {
        const tid = String(msg.params?.targetId ?? '')
        if (failSet.has(tid)) {
          return reply({ success: false })
        }
        if (delayPending.has(tid)) {
          delayPending.delete(tid)
          setTimeout(() => {
            targets = targets.filter(t => t.targetId !== tid)
            activeSocket?.send(JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId: tid } }))
          }, 35)
          return reply({ success: true })
        }
        targets = targets.filter(t => t.targetId !== tid)
        return reply({ success: true })
      }
      if (msg.method === 'Page.close') {
        const tid = msg.sessionId ? cdpSessionToTarget.get(msg.sessionId) : undefined
        if (tid) {
          targets = targets.filter(t => t.targetId !== tid)
        }
        return reply({})
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from('jpeg-shot').toString('base64') })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/close-test`,
    calls,
    removeAndDestroy(targetId: string) {
      targets = targets.filter(t => t.targetId !== targetId)
      activeSocket?.send(JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId } }))
    },
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('Stream/quality menu icons, 16px left icon axis & active tab close switching', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.restoreAllMocks()
  })

  it('renders a 14x14 SVG icon on every single transport and quality option (8/8 options) in BrowserStreamModeMenuPanel', async () => {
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

    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('webrtc', { autoReason: 'remote-auto-webrtc' })

    await act(async () => {
      root!.render(
        <BrowserStreamModeMenuPanel
          zh
          streamMode="auto"
          streamQuality="auto"
          metricsStore={metricsStore}
          onSelectStreamMode={() => {}}
          onSelectStreamQuality={() => {}}
        />,
      )
    })

    const modeOptions = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-stream-mode-option]'))
    const qualityOptions = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-stream-quality-option]'))
    expect(modeOptions.map(el => el.getAttribute('data-stream-mode-option'))).toEqual([
      'auto',
      'webrtc',
      'h264',
      'binary',
    ])
    expect(qualityOptions.map(el => el.getAttribute('data-stream-quality-option'))).toEqual([
      'auto',
      'smooth',
      'balanced',
      'sharp',
    ])

    const allOptions = [...modeOptions, ...qualityOptions]
    expect(allOptions).toHaveLength(8)

    for (const optionBtn of allOptions) {
      const leadingIcon = optionBtn.querySelector<SVGSVGElement>('svg.cxb-stream-menu-option-icon')
      expect(leadingIcon, `missing leading icon on ${optionBtn.textContent}`).not.toBeNull()
      expect(leadingIcon!.getAttribute('width')).toBe('14')
      expect(leadingIcon!.getAttribute('height')).toBe('14')
      expect(leadingIcon!.getAttribute('stroke-width')).toBe('1.75')
      // Leading icon must precede the option label so vertical text alignment is identical across all 8 rows
      const label = optionBtn.querySelector('.cxb-browser-menu-label')
      expect(label).not.toBeNull()
      expect(optionBtn.firstElementChild).toBe(leadingIcon)
    }

    expect(host.querySelector('[data-stream-mode-option="auto"] [data-stream-mode-icon="auto"]')).not.toBeNull()
    expect(host.querySelector('[data-stream-quality-option="auto"] [data-stream-quality-icon="auto"]')).not.toBeNull()
    expect(host.querySelector('[data-stream-quality-option="smooth"] [data-stream-quality-icon="smooth"]'))
      .not.toBeNull()
    expect(host.querySelector('[data-stream-quality-option="balanced"] [data-stream-quality-icon="balanced"]'))
      .not.toBeNull()
    expect(host.querySelector('[data-stream-quality-option="sharp"] [data-stream-quality-icon="sharp"]')).not.toBeNull()
  })

  it('locks Browser, Desktop CUA, and Mobile ADB toolbars & search bars to the exact 16px left vertical icon axis (deltaX = 0px)', async () => {
    const browserCss = readFileSync(path.join(PACKAGES_ROOT, 'plugin-browser-cdp/src/ui/browser-cdp.css'), 'utf8')
    const settingsCss = readFileSync(
      path.join(PACKAGES_ROOT, 'plugin-browser-cdp/src/ui/browser-cdp-settings.css'),
      'utf8',
    )
    const cuaCss = readFileSync(path.join(PACKAGES_ROOT, 'plugin-desktop-cua/src/ui/desktop-cua.css'), 'utf8')
    const adbCss = readFileSync(path.join(PACKAGES_ROOT, 'plugin-mobile-adb/src/ui/mobile-adb.css'), 'utf8')

    // 9px padding-inline-start + (30px button - 16px icon) / 2 = 16.0px across all 3 toolbars
    expect(browserCss).toMatch(
      /\.cxb-toolbar\s*\{[^}]*--cxb-toolbar-control-h:\s*30px;[^}]*padding-inline-start:\s*9px;/su,
    )
    expect(cuaCss).toMatch(/\.cxc-toolbar\s*\{[^}]*--cxc-toolbar-control-h:\s*30px;[^}]*padding-inline-start:\s*9px;/su)
    expect(adbCss).toMatch(/\.cxm-toolbar\s*\{[^}]*--cxm-toolbar-control-h:\s*30px;[^}]*padding-inline-start:\s*9px;/su)

    // Search bar leading 16px icon sits at padding-inline-start: 16px (deltaX = 0.0px vs toolbar icon)
    expect(settingsCss).toMatch(
      /\.cxb-newtab-search-bar\s+\.cxh-sidebar-search-bar__row\s*\{[^}]*padding-inline-start:\s*16px;/su,
    )
    expect(cuaCss).toMatch(
      /\.cxc-picker-search-bar\s+\.cxh-sidebar-search-bar__row\s*\{[^}]*padding-inline-start:\s*16px;/su,
    )
    expect(adbCss).toMatch(
      /\.cxm-picker-search-bar\s+\.cxh-sidebar-search-bar__row\s*\{[^}]*padding-inline-start:\s*16px;/su,
    )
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

    await act(async () => {
      root!.render(
        <div>
          <BrowserCdpToolbar
            zh
            nodes={[{ nodeId: 'self', displayName: '本机', isSelf: true, health: 'healthy' }]}
            selectedNodeId="self"
            profiles={[]}
            discovered={[]}
            selectedSource=""
            session={{
              sessionId: 'bs-axis-1',
              profileName: 'Chrome',
              browserVersion: 'Chrome/134.0.0.0',
              mode: 'auto-discover',
              status: 'connected',
              createdAt: new Date().toISOString(),
            }}
            urlInput="https://example.com/"
            mode="interact"
            viewportMode="fit-pane"
            streamMode="auto"
            streamQuality="auto"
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
          />
          <BrowserCdpNewTabView
            zh
            openWindows={[{
              id: 'w-1',
              source: 'session',
              sessionId: 'bs-axis-1',
              targetId: 't-1',
              title: 'Example',
              url: 'https://example.com',
              deviceName: '本机',
              nodeId: 'self',
            }]}
            connecting={false}
            onAttachWindow={() => {}}
          />
        </div>,
      )
    })

    // Toolbar [Chrome] icon MUST be 16×16 so 9 + (30 - 16) / 2 = 16.0px exactly
    const brandSvg = host.querySelector<SVGSVGElement>(
      '[data-action="browser-instance-menu"] [data-toolbar-identity-icon="browser"]',
    )
    expect(brandSvg).not.toBeNull()
    expect(brandSvg!.getAttribute('width')).toBe('16')
    expect(brandSvg!.getAttribute('height')).toBe('16')

    // New-tab search bar renders inside `.cxb-newtab-search-bar > .cxh-sidebar-search-bar__inner > .cxh-sidebar-search-bar__row`
    const searchRow = host.querySelector<HTMLElement>('.cxb-newtab-search-bar .cxh-sidebar-search-bar__row')
    const searchIcon = searchRow?.querySelector<HTMLElement>('.cxh-search-icon')
    expect(searchRow).not.toBeNull()
    expect(searchIcon).not.toBeNull()
    expect(searchIcon!.querySelector('svg')).not.toBeNull()
  })

  it('closes active tab by stopping screencast first, waiting for removal / Page.close fallback, switching activeTargetId to adjacent tab, rebinding WS stream, and emitting targetSwitched / targetDestroyed', async () => {
    const mock = await createCloseTargetMockCdp({
      initialTargets: [
        { targetId: 't-1', type: 'page', title: 'First Tab', url: 'https://first.test/' },
        { targetId: 't-2', type: 'page', title: 'Previous Tab', url: 'https://prev.test/' },
        { targetId: 't-3', type: 'page', title: '云开发 - 字节云', url: 'https://cloud.test/' },
      ],
      delayedRemoveIds: ['t-3'],
      failCloseTargetIds: ['t-2'],
    })
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'close-tab-profile',
        name: 'Close Tab Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'close-tab-profile',
    })
    // Activate bottom tab t-3
    await service.activateTarget(session.sessionId, 't-3')

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({
        principal: { accountId: 'owner', role: 'admin' },
        policy: FULL_POLICY,
      }),
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-3&binary=1`,
    )
    const wsEvents: Array<{
      readonly type: string
      readonly targetId?: string
      readonly url?: string
      readonly targets?: readonly CdpTargetInfo[]
    }> = []
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return
      const msg = JSON.parse(String(raw)) as {
        type?: string
        targetId?: string
        url?: string
        targets?: readonly CdpTargetInfo[]
      }
      if (msg.type === 'targetSwitched' || msg.type === 'targetDestroyed') {
        wsEvents.push({ type: msg.type, targetId: msg.targetId, url: msg.url, targets: msg.targets })
      }
    })
    await new Promise<void>(resolve => ws.once('open', resolve))
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    })
    await new Promise(r => setTimeout(r, 45))

    const callsBeforeClose = mock.calls.length
    const remainingAfterT3 = await service.closeTarget(session.sessionId, 't-3')

    // 1. Screencast on t-3 MUST stop BEFORE Target.closeTarget('t-3')
    const closePhaseCalls = mock.calls.slice(callsBeforeClose)
    const stopIdx = closePhaseCalls.findIndex(c => c.method === 'Page.stopScreencast' && c.sessionId === 'cdp-sess-t-3')
    const closeIdx = closePhaseCalls.findIndex(c => c.method === 'Target.closeTarget' && c.params.targetId === 't-3')
    expect(stopIdx).toBeGreaterThanOrEqual(0)
    expect(closeIdx).toBeGreaterThan(stopIdx)

    // 2. Closed t-3 is filtered out cleanly and activeTargetId switches to adjacent previous tab t-2
    expect(remainingAfterT3.map(t => t.targetId)).toEqual(['t-1', 't-2'])
    expect(remainingAfterT3.find(t => t.targetId === 't-2')?.active).toBe(true)
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-2')

    // 3. WS stream receives targetSwitched -> t-2 and rebinds Page.startScreencast to t-2
    await new Promise(r => setTimeout(r, 50))
    const switchedToT2 = wsEvents.find(ev => ev.type === 'targetSwitched' && ev.targetId === 't-2')
    expect(switchedToT2).toBeDefined()
    expect(switchedToT2?.url).toBe('https://prev.test/')
    expect(
      mock.calls.slice(callsBeforeClose).some(
        c => c.method === 'Page.startScreencast' && c.sessionId === 'cdp-sess-t-2',
      ),
    ).toBe(true)

    // 4. Closing t-2 when Target.closeTarget returns false falls back to Page.close and switches to t-1
    const remainingAfterT2 = await service.closeTarget(session.sessionId, 't-2')
    expect(mock.calls.some(c => c.method === 'Page.close' && c.sessionId === 'cdp-sess-t-2')).toBe(true)
    expect(remainingAfterT2.map(t => t.targetId)).toEqual(['t-1'])
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-1')

    await new Promise(r => setTimeout(r, 50))
    expect(wsEvents.some(ev => ev.type === 'targetSwitched' && ev.targetId === 't-1')).toBe(true)

    // 5. Closing the last remaining tab t-1 clears activeTargetId and emits targetDestroyed
    const remainingAfterT1 = await service.closeTarget(session.sessionId, 't-1')
    expect(remainingAfterT1).toEqual([])
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBeUndefined()
    await new Promise(r => setTimeout(r, 40))
    expect(wsEvents.some(ev => ev.type === 'targetDestroyed' && ev.targetId === 't-1')).toBe(true)
  })

  it('auto-switches activeTargetId and emits targetSwitched when the active tab is closed externally via Target.targetDestroyed', async () => {
    const mock = await createCloseTargetMockCdp({
      initialTargets: [
        { targetId: 'ext-1', type: 'page', title: 'Stay Tab', url: 'https://stay.test/' },
        { targetId: 'ext-2', type: 'page', title: 'Closed Externally', url: 'https://ext.test/' },
      ],
    })
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'ext-close-profile',
        name: 'Ext Close Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'ext-close-profile',
    })
    await service.activateTarget(session.sessionId, 'ext-2')

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({
        principal: { accountId: 'owner', role: 'admin' },
        policy: FULL_POLICY,
      }),
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=ext-2&binary=1`,
    )
    const switchedTo: string[] = []
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return
      const msg = JSON.parse(String(raw)) as { type?: string; targetId?: string }
      if (msg.type === 'targetSwitched' && msg.targetId) switchedTo.push(msg.targetId)
    })
    await new Promise<void>(resolve => ws.once('open', resolve))
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    })
    await new Promise(r => setTimeout(r, 45))

    mock.removeAndDestroy('ext-2')
    await new Promise(r => setTimeout(r, 60))

    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('ext-1')
    expect(switchedTo).toContain('ext-1')
  })

  it('BrowserPagesSidebar [×] fires ONLY onClosePage (never onSelectPage), and BrowserCdpPane switches active tab + URL bar + tab list immediately on close', async () => {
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

    // 1. Standalone BrowserPagesSidebar click isolation check
    const onSelectPage = vi.fn()
    const onClosePage = vi.fn()
    await act(async () => {
      root!.render(
        <BrowserPagesSidebar
          zh
          mode="expanded"
          activePageId="bs-sb:t-2"
          pages={[
            { id: 'bs-sb:t-1', title: 'Docs', url: 'https://docs.test/', sessionId: 'bs-sb', targetId: 't-1' },
            {
              id: 'bs-sb:t-2',
              title: '云开发 - 字节云',
              url: 'https://cloud.test/',
              sessionId: 'bs-sb',
              targetId: 't-2',
              active: true,
            },
          ]}
          onModeChange={() => {}}
          onSelectPage={onSelectPage}
          onClosePage={onClosePage}
          onNewPage={() => {}}
        />,
      )
    })

    const closeBtn = host.querySelector<HTMLButtonElement>(
      '[data-action="close-page-option"][data-page-id="bs-sb:t-2"]',
    )
    expect(closeBtn).not.toBeNull()
    expect(closeBtn!.closest('button.cxb-vtab-row-main')).toBeNull()
    await act(async () => {
      closeBtn!.click()
    })
    expect(onClosePage).toHaveBeenCalledTimes(1)
    expect(onClosePage.mock.calls[0]![0]?.targetId).toBe('t-2')
    expect(onSelectPage).not.toHaveBeenCalled()

    // 2. Full BrowserCdpPane active tab close switches session.activeTargetId, URL bar, and tab list
    window.localStorage.setItem('cordisx:browser-cdp:pages-sidebar-mode:v1', 'expanded')
    const currentTargets: CdpTargetInfo[] = [
      { targetId: 't-1', type: 'page', title: 'Home', url: 'https://home.test/', attached: true, active: false },
      {
        targetId: 't-2',
        type: 'page',
        title: '云开发 - 字节云',
        url: 'https://cloud.test/',
        attached: true,
        active: true,
      },
    ]
    const closeTargetSpy = vi.fn(async (_sid: string, tid: string) => {
      const next = currentTargets.filter(t => t.targetId !== tid).map((t, idx, arr) => ({
        ...t,
        active: idx === arr.length - 1,
      }))
      currentTargets.splice(0, currentTargets.length, ...next)
      return next
    })
    const activateTargetSpy = vi.fn(async () => currentTargets)
    const updatePaneSpy = vi.fn()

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
      listTargets: async () => [...currentTargets],
      createTarget: async () => [...currentTargets],
      activateTarget: activateTargetSpy,
      closeTarget: closeTargetSpy,
      navigate: async () => ({}),
      setViewport: async () => {},
      inspectPoint: async () => {
        throw new Error('unused')
      },
      captureScreenshot: async () => {
        throw new Error('unused')
      },
      interact: async () => {},
      buildStreamWsUrl: () => 'ws://127.0.0.1/unused',
    }

    await act(async () => {
      root!.render(
        <BrowserCdpPane
          apiClient={api}
          disableWebSocket
          disableEffectsStream
          initialSession={{
            sessionId: 'bs-pane-close',
            profileName: 'Local Chrome',
            mode: 'auto-discover',
            status: 'connected',
            activeTargetId: 't-2',
            activeUrl: 'https://cloud.test/',
            activeTitle: '云开发 - 字节云',
            createdAt: new Date().toISOString(),
          }}
          initialTargets={[...currentTargets]}
          context={{
            pane: {
              paneId: 'pane-close-1',
              type: 'browser-cdp',
              title: '云开发 - 字节云',
              params: { sessionId: 'bs-pane-close', targetId: 't-2' },
              scope: 'conversation',
            },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane: updatePaneSpy,
            closePane: () => {},
            submitReviewComment: async () => {},
          }}
        />,
      )
    })
    await act(async () => {
      await new Promise(r => setTimeout(r, 20))
    })

    const activeCloseBtn = host.querySelector<HTMLButtonElement>(
      '[data-action="close-page-option"][data-page-id="bs-pane-close:t-2"]',
    )
    expect(activeCloseBtn).not.toBeNull()
    await act(async () => {
      activeCloseBtn!.click()
      await new Promise(r => setTimeout(r, 20))
    })

    expect(closeTargetSpy).toHaveBeenCalledWith('bs-pane-close', 't-2')
    expect(activateTargetSpy).not.toHaveBeenCalled()

    // Closed tab disappears from sidebar, t-1 becomes selected, and URL bar switches to https://home.test/
    expect(host.querySelector('[data-page-option="bs-pane-close:t-2"]')).toBeNull()
    const remainingTab = host.querySelector<HTMLButtonElement>('[data-page-option="bs-pane-close:t-1"]')
    expect(remainingTab?.getAttribute('data-selected')).toBe('true')
    const urlInput = host.querySelector<HTMLInputElement>('.cxb-url-input input, input.cxb-url-input')
    expect(urlInput?.value).toBe('https://home.test/')
    expect(updatePaneSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ targetId: 't-1', url: 'https://home.test/' }),
      }),
    )

    // Closing the final remaining tab t-1 cleanly returns to New Tab view!
    const lastCloseBtn = host.querySelector<HTMLButtonElement>(
      '[data-action="close-page-option"][data-page-id="bs-pane-close:t-1"]',
    )
    expect(lastCloseBtn).not.toBeNull()
    await act(async () => {
      lastCloseBtn!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(closeTargetSpy).toHaveBeenCalledWith('bs-pane-close', 't-1')
    expect(host.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()
  })

  it('hardens page reload with Page.enable + post-reload screencast capture and intercepts Cmd/Ctrl+R & F5 in BrowserInlineImeProxy', async () => {
    // 1. Server reload: Page.enable + Page.reload + post-reload Page.captureScreenshot
    const mock = await createCloseTargetMockCdp({
      initialTargets: [
        { targetId: 'r-1', type: 'page', title: 'Reload Target', url: 'https://reload.test/' },
      ],
    })
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'reload-profile',
        name: 'Reload Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'reload-profile',
    })

    const screencast = await service.startScreencast(session.sessionId, () => {}, { targetId: 'r-1' })
    cleanups.push(() => screencast.stop())
    await new Promise(r => setTimeout(r, 20))

    const callsBeforeReload = mock.calls.length
    await service.navigate(session.sessionId, { action: 'reload', ignoreCache: true })
    await new Promise(r => setTimeout(r, 40))

    const reloadCalls = mock.calls.slice(callsBeforeReload)
    const enableIdx = reloadCalls.findIndex(c => c.method === 'Page.enable' && c.sessionId === 'cdp-sess-r-1')
    const reloadIdx = reloadCalls.findIndex(
      c => c.method === 'Page.reload' && c.sessionId === 'cdp-sess-r-1' && c.params.ignoreCache === true,
    )
    const captureIdx = reloadCalls.findIndex(
      c => c.method === 'Page.captureScreenshot' && c.sessionId === 'cdp-sess-r-1',
    )
    expect(enableIdx).toBeGreaterThanOrEqual(0)
    expect(reloadIdx).toBeGreaterThan(enableIdx)
    expect(captureIdx).toBeGreaterThan(reloadIdx) // 2. BrowserInlineImeProxy intercepts Cmd+R, Shift+Cmd+R, Ctrl+R, and F5 to reload the remote page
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

    const onReload = vi.fn()
    const onKeyAction = vi.fn()
    await act(async () => {
      root!.render(
        <BrowserInlineImeProxy
          zh
          enabled
          stageWidth={800}
          stageHeight={600}
          frameDimensions={{ width: 1280, height: 800 }}
          onInsertText={() => {}}
          onKeyAction={onKeyAction}
          onReload={onReload}
        />,
      )
    })

    const proxy = host.querySelector<HTMLTextAreaElement>('[data-browser-ime-proxy="true"]')
    expect(proxy).not.toBeNull()

    const fireKey = (init: KeyboardEventInit) => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      act(() => {
        proxy!.dispatchEvent(ev)
      })
      return ev
    }

    expect(fireKey({ key: 'r', metaKey: true }).defaultPrevented).toBe(true)
    expect(fireKey({ key: 'R', metaKey: true, shiftKey: true }).defaultPrevented).toBe(true)
    expect(fireKey({ key: 'r', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(fireKey({ key: 'F5' }).defaultPrevented).toBe(true)

    expect(onReload.mock.calls).toEqual([
      [{ ignoreCache: false }],
      [{ ignoreCache: true }],
      [{ ignoreCache: false }],
      [{ ignoreCache: false }],
    ])
    expect(onKeyAction).not.toHaveBeenCalled()
  })
})

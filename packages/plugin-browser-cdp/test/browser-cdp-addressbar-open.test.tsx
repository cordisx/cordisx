// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import { BrowserCdpSessionService } from '../src/session-service.js'
import type { CdpClient } from '../src/cdp-client.js'
import type { ConversationPaneRenderContext, PublicBrowserProfile } from '../src/types.js'
import { normalizeNavigableUrl, parseNavigableUrl } from '../src/url-utils.js'
import { type BrowserCdpApiClient, BrowserCdpPane, type BrowserProfilesResponse } from '../src/ui/index.js'

const DEFAULT_TEST_PROFILES: readonly PublicBrowserProfile[] = [
  {
    id: 'local-chrome-discover',
    name: '本机 Chrome 自动发现',
    description: '扫描 DevToolsActivePort，免重启连接',
    mode: 'auto-discover',
    enabled: true,
    hasCdpUrl: false,
    autoDiscoverPorts: [9222, 9223],
    viewportMode: 'fit-pane',
    meshAccessLevel: 'comment-inspect',
    layer: 'default',
    locked: false,
    overridden: false,
  },
  {
    id: 'managed-isolated-chrome',
    name: '隔离托管 Chrome 实例',
    description: '独立 user-data-dir 托管启动',
    mode: 'managed-launch',
    enabled: true,
    hasCdpUrl: false,
    viewportMode: 'fit-pane',
    launchConfig: {
      headless: false,
      windowSize: { width: 1280, height: 800 },
    },
    meshAccessLevel: 'comment-inspect',
    layer: 'default',
    locked: false,
    overridden: false,
  },
]

function createMockApi(overrides: Partial<BrowserCdpApiClient> = {}): BrowserCdpApiClient {
  const profilesResponse: BrowserProfilesResponse = {
    profiles: DEFAULT_TEST_PROFILES,
    lockedIds: [],
    canManagePlatform: true,
    canLaunchPrivileged: true,
    canManageProfiles: true,
    canComment: true,
    canInteract: true,
    meshAttached: true,
    localNodeId: 'node-mac-1',
  }

  return {
    listProfiles: vi.fn(async () => profilesResponse),
    listMeshNodes: vi.fn(async () => [
      { nodeId: 'node-mac-1', displayName: 'MacBook Pro', isSelf: true, health: 'healthy' as const },
    ]),
    saveProfile: vi.fn(async () => ({ profile: DEFAULT_TEST_PROFILES[1]! })),
    deleteProfile: vi.fn(async () => {}),
    setProfileLock: vi.fn(async () => {}),
    discoverLocal: vi.fn(async () => []),
    listOpenWindows: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    startSession: vi.fn(async input => ({
      sessionId: input.profileId === 'managed-isolated-chrome' ? 'bs-managed-1' : 'bs-local-1',
      profileId: input.profileId ?? 'local-chrome-discover',
      profileName: input.profileId === 'managed-isolated-chrome' ? '隔离托管 Chrome 实例' : '本机 Chrome 自动发现',
      mode: input.profileId === 'managed-isolated-chrome' ? ('managed-launch' as const) : ('auto-discover' as const),
      status: 'connected' as const,
      activeTargetId: 't-1',
      activeUrl: input.initialUrl ?? 'about:blank',
      activeTitle: 'Loaded Page',
      targetNodeId: 'node-mac-1',
      createdAt: new Date().toISOString(),
    })),
    stopSession: vi.fn(async () => {}),
    listTargets: vi.fn(async () => [
      { targetId: 't-1', type: 'page', title: 'Loaded Page', url: 'https://github.com/', active: true },
    ]),
    createTarget: vi.fn(async (_sid, url) => [
      { targetId: 't-2', type: 'page', title: url ?? 'New Tab', url: url ?? 'about:blank', active: true },
    ]),
    activateTarget: vi.fn(async () => []),
    closeTarget: vi.fn(async () => []),
    navigate: vi.fn(async (_id, input) => ({ activeUrl: input.url })),
    setViewport: vi.fn(async () => {}),
    getFavicon: vi.fn(async () => ({})),
    inspectPoint: vi.fn(async () => ({
      tagName: 'div',
      selector: 'div',
      textSnippet: '',
      box: { x: 0, y: 0, width: 10, height: 10 },
      keyStyles: {},
    })),
    captureScreenshot: vi.fn(async () => ({ format: 'png' as const, dataUrl: 'data:image/png;base64,AAA' })),
    interact: vi.fn(async () => {}),
    buildStreamWsUrl: () => 'ws://127.0.0.1/api/browser-cdp/stream',
    ...overrides,
  }
}

function makeContext(params: Record<string, unknown> = {}): ConversationPaneRenderContext {
  return {
    pane: {
      paneId: 'pane-address-test',
      type: 'browser-cdp',
      title: '新标签页',
      params,
      scope: 'conversation',
    },
    activeConversationId: 'conv-1',
    locale: 'zh-CN',
    updatePane: vi.fn(),
    closePane: vi.fn(),
    submitReviewComment: vi.fn(async () => {}),
  }
}

async function typeAndPressEnter(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector('.cxb-url-input input') as HTMLInputElement
  expect(input).not.toBeNull()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('BrowserCdpPane address bar URL normalization & direct-open UX', () => {
  let container: HTMLElement
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    container = document.getElementById('root')!
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    document.body.innerHTML = ''
  })

  it('normalizes public domains to https://, localhost/private IPs to http://, and rejects empty/invalid/unsupported inputs', () => {
    expect(normalizeNavigableUrl('github.com')).toBe('https://github.com/')
    expect(normalizeNavigableUrl('baidu.com/s?wd=1')).toBe('https://baidu.com/s?wd=1')
    expect(normalizeNavigableUrl('https://example.com')).toBe('https://example.com/')
    expect(normalizeNavigableUrl('http://example.com/docs')).toBe('http://example.com/docs')
    expect(normalizeNavigableUrl('localhost:57870')).toBe('http://localhost:57870/')
    expect(normalizeNavigableUrl('localhost')).toBe('http://localhost/')
    expect(normalizeNavigableUrl('127.0.0.1:57870')).toBe('http://127.0.0.1:57870/')
    expect(normalizeNavigableUrl('192.168.1.25:8080/app')).toBe('http://192.168.1.25:8080/app')
    expect(normalizeNavigableUrl('10.0.0.4:3000')).toBe('http://10.0.0.4:3000/')
    expect(normalizeNavigableUrl('172.16.0.9')).toBe('http://172.16.0.9/')
    expect(normalizeNavigableUrl('[::1]:57870')).toBe('http://[::1]:57870/')
    expect(normalizeNavigableUrl('//example.com/path')).toBe('https://example.com/path')
    expect(normalizeNavigableUrl('//localhost:57870/api')).toBe('http://localhost:57870/api')
    expect(normalizeNavigableUrl('about:blank')).toBe('about:blank')

    expect(parseNavigableUrl('')).toEqual({ ok: false, reason: 'empty' })
    expect(parseNavigableUrl('   ')).toEqual({ ok: false, reason: 'empty' })
    expect(parseNavigableUrl('javascript:alert(1)')).toEqual({ ok: false, reason: 'unsupported-scheme' })
    expect(parseNavigableUrl('file:///etc/passwd')).toEqual({ ok: false, reason: 'unsupported-scheme' })
    expect(parseNavigableUrl('ftp://files.example.com')).toEqual({ ok: false, reason: 'unsupported-scheme' })
    expect(parseNavigableUrl('not a valid url')).toEqual({ ok: false, reason: 'invalid' })
    expect(parseNavigableUrl('justaword')).toEqual({ ok: false, reason: 'invalid' })
    expect(parseNavigableUrl('https://')).toEqual({ ok: false, reason: 'invalid' })
  })

  it('auto-starts managed profile on Enter when !session with bare domain (github.com) and full URL (https://example.com)', async () => {
    let resolveStart!: (value: Awaited<ReturnType<BrowserCdpApiClient['startSession']>>) => void
    const startSession = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<BrowserCdpApiClient['startSession']>>>(resolve => {
          resolveStart = resolve
        }),
    )
    const api = createMockApi({
      startSession,
      listTargets: vi.fn(async () => [
        { targetId: 't-gh', type: 'page', title: 'GitHub', url: 'https://github.com/', active: true },
      ]),
    })
    const context = makeContext({ profileId: 'managed-isolated-chrome' })

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context,
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    // 1. Type bare domain `github.com` and press Enter -> immediately shows inline loading status on New Tab
    await typeAndPressEnter(container, 'github.com')
    const loadingBanner = container.querySelector('[data-browser-address-banner="true"]')
    expect(loadingBanner).not.toBeNull()
    expect(loadingBanner?.getAttribute('data-banner-kind')).toBe('loading')
    expect(loadingBanner?.textContent).toContain('正在启动/连接「隔离托管 Chrome 实例」并打开 https://github.com/')
    expect(startSession).toHaveBeenCalledWith({
      profileId: 'managed-isolated-chrome',
      forceRetry: true,
      initialUrl: 'https://github.com/',
    })

    // Resolve managed session startup -> transitions smoothly into connected canvas with bound URL & title
    await act(async () => {
      resolveStart({
        sessionId: 'bs-managed-1',
        profileId: 'managed-isolated-chrome',
        profileName: '隔离托管 Chrome 实例',
        mode: 'managed-launch',
        status: 'connected',
        activeTargetId: 't-gh',
        activeUrl: 'https://github.com/',
        activeTitle: 'GitHub',
        targetNodeId: 'node-mac-1',
        createdAt: new Date().toISOString(),
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('canvas')).not.toBeNull()
    expect(container.querySelector('[data-browser-address-banner="true"]')).toBeNull()
    expect(context.updatePane).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'GitHub',
        params: expect.objectContaining({ sessionId: 'bs-managed-1', url: 'https://github.com/' }),
      }),
    )

    // 2. Full URL on a fresh New Tab (`https://example.com`) also opens cleanly
    const apiFull = createMockApi({
      listTargets: vi.fn(async () => [
        { targetId: 't-ex', type: 'page', title: 'Example Domain', url: 'https://example.com/', active: true },
      ]),
    })
    const contextFull = makeContext({ profileId: 'managed-isolated-chrome' })
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'full-url-tab',
          context: contextFull,
          apiClient: apiFull,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })
    await typeAndPressEnter(container, 'https://example.com')
    expect(apiFull.startSession).toHaveBeenCalledWith({
      profileId: 'managed-isolated-chrome',
      forceRetry: true,
      initialUrl: 'https://example.com/',
    })
    expect(container.querySelector('canvas')).not.toBeNull()
  })

  it('reuses an existing connected auto-discover session immediately without re-prompting Chrome', async () => {
    const api = createMockApi({
      listSessions: vi.fn(async () => [
        {
          sessionId: 'bs-existing-local',
          profileId: 'local-chrome-discover',
          profileName: '本机 Chrome 自动发现',
          mode: 'auto-discover' as const,
          status: 'connected' as const,
          activeTargetId: 't-old',
          activeUrl: 'https://cordisx.dev/',
          activeTitle: 'CordisX',
          targetNodeId: 'node-mac-1',
          createdAt: new Date().toISOString(),
        },
      ]),
      createTarget: vi.fn(async (_sid, url) => [
        { targetId: 't-old', type: 'page', title: 'CordisX', url: 'https://cordisx.dev/' },
        { targetId: 't-baidu', type: 'page', title: '百度一下', url: url ?? '', active: true },
      ]),
    })
    const context = makeContext()

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context,
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    await typeAndPressEnter(container, 'baidu.com/s?wd=1')
    expect(api.startSession).not.toHaveBeenCalled()
    expect(api.discoverLocal).not.toHaveBeenCalled()
    expect(api.createTarget).toHaveBeenCalledWith('bs-existing-local', 'https://baidu.com/s?wd=1')
    expect(container.querySelector('canvas')).not.toBeNull()
  })

  it('shows actionable New Tab banner when auto-discover finds no Chrome endpoint, and 1-click fallback launches managed Chrome with the pending URL', async () => {
    const api = createMockApi({
      discoverLocal: vi.fn(async () => []),
      listTargets: vi.fn(async () => [
        { targetId: 't-gh', type: 'page', title: 'GitHub', url: 'https://github.com/', active: true },
      ]),
    })
    const context = makeContext()

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context,
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    await typeAndPressEnter(container, 'github.com')

    // Actionable banner MUST be visible directly on the New Tab view (never silent!)
    const banner = container.querySelector('[data-browser-address-banner="true"]')
    expect(banner).not.toBeNull()
    expect(banner?.getAttribute('data-banner-kind')).toBe('no-chrome-found')
    expect(banner?.textContent).toContain('未检测到可连接的本机 Chrome')
    expect(api.startSession).not.toHaveBeenCalled()

    const fallbackBtn = banner!.querySelector('[data-action="fallback-managed-chrome"]') as HTMLButtonElement
    expect(fallbackBtn).not.toBeNull()
    expect(fallbackBtn.textContent).toContain('用隔离托管 Chrome 打开此链接')
    expect(banner!.querySelector('[data-action="banner-manage-devices-accounts"]')).not.toBeNull()
    expect(banner!.querySelector('[data-action="retry-address-open"]')).not.toBeNull()

    // Clicking 1-click fallback immediately launches managed Chrome with the normalized pending URL!
    await act(async () => {
      fallbackBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(api.startSession).toHaveBeenCalledWith({
      profileId: 'managed-isolated-chrome',
      forceRetry: true,
      initialUrl: 'https://github.com/',
    })
    expect(container.querySelector('canvas')).not.toBeNull()
    expect(container.querySelector('[data-browser-address-banner="true"]')).toBeNull()
  })

  it('shows Chrome approval hint while auto-discover connects, handles CDP_APPROVAL_DECLINED with actionable banner, and launches managed Chrome on 1-click fallback', async () => {
    let rejectLocalConnect!: (err: Error) => void
    const startSession = vi.fn(async (input: Parameters<BrowserCdpApiClient['startSession']>[0]) => {
      if (input.profileId === 'managed-isolated-chrome') {
        return {
          sessionId: 'bs-managed-fallback',
          profileId: 'managed-isolated-chrome',
          profileName: '隔离托管 Chrome 实例',
          mode: 'managed-launch' as const,
          status: 'connected' as const,
          activeTargetId: 't-ex',
          activeUrl: input.initialUrl ?? 'https://example.com/',
          activeTitle: 'Example Domain',
          targetNodeId: 'node-mac-1',
          createdAt: new Date().toISOString(),
        }
      }
      return await new Promise<Awaited<ReturnType<BrowserCdpApiClient['startSession']>>>((_resolve, reject) => {
        rejectLocalConnect = reject
      })
    })

    const api = createMockApi({
      discoverLocal: vi.fn(async () => [
        {
          id: 'ep-local-chrome',
          browserName: 'Google Chrome',
          browserVersion: 'Chrome/144',
          source: 'devtools-active-port' as const,
          label: 'Google Chrome · Chrome/144',
          targetCount: 2,
          discoveredAt: new Date().toISOString(),
        },
      ]),
      startSession,
      listTargets: vi.fn(async () => [
        { targetId: 't-ex', type: 'page', title: 'Example Domain', url: 'https://example.com/', active: true },
      ]),
    })
    const context = makeContext()

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context,
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    await typeAndPressEnter(container, 'https://example.com')

    // 1. While waiting for Chrome's "Allow remote debugging?" dialog, shows clear approval hint + 1-click managed fallback
    const pendingBanner = container.querySelector('[data-browser-address-banner="true"]')
    expect(pendingBanner).not.toBeNull()
    expect(pendingBanner?.getAttribute('data-banner-kind')).toBe('approval-pending')
    expect(pendingBanner?.textContent).toContain('要允许远程调试吗？')
    expect(pendingBanner?.querySelector('[data-action="fallback-managed-chrome"]')?.textContent).toContain(
      '改用隔离托管 Chrome 打开',
    )
    expect(startSession).toHaveBeenCalledWith({
      discoveredEndpointId: 'ep-local-chrome',
      profileId: 'local-chrome-discover',
      forceRetry: true,
      initialUrl: 'https://example.com/',
    })

    // 2. Reject with CDP_APPROVAL_DECLINED -> renders actionable declined banner with 1-click managed Chrome button
    const declinedErr = Object.assign(
      new Error('Chrome remote debugging connection was declined or timed out.'),
      { code: 'CDP_APPROVAL_DECLINED', status: 409 },
    )
    await act(async () => {
      rejectLocalConnect(declinedErr)
      await Promise.resolve()
      await Promise.resolve()
    })

    const declinedBanner = container.querySelector('[data-browser-address-banner="true"]')
    expect(declinedBanner).not.toBeNull()
    expect(declinedBanner?.getAttribute('data-banner-kind')).toBe('approval-declined')
    expect(declinedBanner?.textContent).toContain('本机 Chrome 远程调试未获允许')

    const fallbackBtn = declinedBanner!.querySelector('[data-action="fallback-managed-chrome"]') as HTMLButtonElement
    expect(fallbackBtn).not.toBeNull()
    expect(fallbackBtn.textContent).toContain('用隔离托管 Chrome 打开此链接')

    // 3. Clicking 1-click fallback immediately launches managed Chrome with the pending URL!
    await act(async () => {
      fallbackBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(startSession).toHaveBeenCalledWith({
      profileId: 'managed-isolated-chrome',
      forceRetry: true,
      initialUrl: 'https://example.com/',
    })
    expect(container.querySelector('canvas')).not.toBeNull()
    expect(container.querySelector('[data-browser-address-banner="true"]')).toBeNull()
  })

  it('allows 1-click switch to managed Chrome immediately while local Chrome approval is still pending', async () => {
    let resolveLocalConnect!: (value: Awaited<ReturnType<BrowserCdpApiClient['startSession']>>) => void
    const startSession = vi.fn(async (input: Parameters<BrowserCdpApiClient['startSession']>[0]) => {
      if (input.profileId === 'managed-isolated-chrome') {
        return {
          sessionId: 'bs-managed-fast',
          profileId: 'managed-isolated-chrome',
          profileName: '隔离托管 Chrome 实例',
          mode: 'managed-launch' as const,
          status: 'connected' as const,
          activeTargetId: 't-local',
          activeUrl: input.initialUrl ?? 'http://localhost:57870/',
          activeTitle: 'Local Dev',
          targetNodeId: 'node-mac-1',
          createdAt: new Date().toISOString(),
        }
      }
      return await new Promise<Awaited<ReturnType<BrowserCdpApiClient['startSession']>>>(resolve => {
        resolveLocalConnect = resolve
      })
    })
    const api = createMockApi({
      discoverLocal: vi.fn(async () => [
        {
          id: 'ep-local-chrome',
          browserName: 'Google Chrome',
          source: 'devtools-active-port' as const,
          label: 'Google Chrome',
          targetCount: 1,
          discoveredAt: new Date().toISOString(),
        },
      ]),
      startSession,
      listTargets: vi.fn(async () => [
        { targetId: 't-local', type: 'page', title: 'Local Dev', url: 'http://localhost:57870/', active: true },
      ]),
    })
    const context = makeContext()

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context,
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    await typeAndPressEnter(container, 'localhost:57870')
    const switchBtn = container.querySelector('[data-action="fallback-managed-chrome"]') as HTMLButtonElement
    expect(switchBtn).not.toBeNull()

    await act(async () => {
      switchBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(startSession).toHaveBeenLastCalledWith({
      profileId: 'managed-isolated-chrome',
      forceRetry: true,
      initialUrl: 'http://localhost:57870/',
    })
    expect(container.querySelector('canvas')).not.toBeNull()

    // Late settlement of the superseded auto-discover promise must be ignored
    await act(async () => {
      resolveLocalConnect({
        sessionId: 'bs-stale',
        profileId: 'local-chrome-discover',
        profileName: '本机 Chrome 自动发现',
        mode: 'auto-discover',
        status: 'connected',
        activeTargetId: 't-stale',
        activeUrl: 'https://stale.example.com/',
        activeTitle: 'Stale',
        createdAt: new Date().toISOString(),
      })
      await Promise.resolve()
    })
    const inputEl = container.querySelector('.cxb-url-input input') as HTMLInputElement
    expect(inputEl.value).toBe('http://localhost:57870/')
  })

  it('shows clear inline feedback for empty or invalid address bar input and clears it when typing', async () => {
    const api = createMockApi()
    const context = makeContext()

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context,
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    await typeAndPressEnter(container, '   ')
    let banner = container.querySelector('[data-browser-address-banner="true"]')
    expect(banner?.getAttribute('data-banner-kind')).toBe('invalid-url')
    expect(banner?.textContent).toContain('请输入要打开的网址')
    expect(api.startSession).not.toHaveBeenCalled()

    await typeAndPressEnter(container, 'javascript:alert(1)')
    banner = container.querySelector('[data-browser-address-banner="true"]')
    expect(banner?.getAttribute('data-banner-kind')).toBe('invalid-url')
    expect(banner?.textContent).toContain('暂不支持此链接协议')

    // Editing URL input clears the invalid-url inline banner
    const input = container.querySelector('.cxb-url-input input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'github.com')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('[data-browser-address-banner="true"]')).toBeNull()
  })

  it('normalizes localhost:57870 and 127.0.0.1:57870 cleanly in BrowserCdpSessionService.startSession(initialUrl) & navigate()', async () => {
    const navigatedUrls: string[] = []
    const fakeClient = {
      isConnected: true,
      connect: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      once: vi.fn(),
      getBrowserVersion: vi.fn(async () => ({ product: 'Chrome/144.0.0.0' })),
      listTargets: vi.fn(async () => [
        { targetId: 't-blank', type: 'page', title: 'about:blank', url: 'about:blank', active: true },
      ]),
      attachToTarget: vi.fn(async () => 'cdp-s-1'),
      createTarget: vi.fn(async () => 't-new'),
      activateTarget: vi.fn(async () => {}),
      navigate: vi.fn(async (_tid: string, url: string) => {
        navigatedUrls.push(url)
      }),
    }

    const service = new BrowserCdpSessionService({
      cdpClientFactory: () => fakeClient as unknown as CdpClient,
      discoverFn: async () => [
        {
          id: 'ep-1',
          browserName: 'Google Chrome',
          source: 'port-probe',
          host: '127.0.0.1',
          port: 9222,
          wsPath: '/devtools/browser/1',
          wsUrl: 'ws://127.0.0.1:9222/devtools/browser/1',
          targetCount: 1,
          discoveredAt: new Date().toISOString(),
        },
      ],
    })

    const policy = { isAdmin: true, can: () => true }
    const session = await service.startSession({
      accountId: 'admin-1',
      policy,
      profileId: 'local-chrome-discover',
      initialUrl: 'localhost:57870',
    })
    expect(session.activeUrl).toBe('http://localhost:57870/')
    expect(navigatedUrls).toContain('http://localhost:57870/')

    const navResult = await service.navigate(session.sessionId, {
      action: 'goto',
      url: '127.0.0.1:57870/api',
    })
    expect(navResult.activeUrl).toBe('http://127.0.0.1:57870/api')
    expect(navigatedUrls).toContain('http://127.0.0.1:57870/api')
  })
})

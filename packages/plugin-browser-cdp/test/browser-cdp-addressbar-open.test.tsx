// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import { BrowserCdpSessionService } from '../src/session-service.js'
import type { CdpClient } from '../src/cdp-client.js'
import type { ConversationPaneRenderContext, PublicBrowserProfile } from '../src/types.js'
import { normalizeNavigableUrl, parseNavigableUrl } from '../src/url-utils.js'
import {
  AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY,
  saveAutoConnectDefaultBrowser,
} from '../src/ui/browser-cdp-pane-utils.js'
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

describe('BrowserCdpPane address bar URL normalization, auto-connect default browser & full-pane centered state', () => {
  let container: HTMLElement
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    window.localStorage.removeItem(AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY)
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
    window.localStorage.removeItem(AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY)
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

  it('autoConnectDefaultBrowser defaults to true (1-shot connect on discovered local Chrome, zero loop on decline), exposes toolbar toggle, and respects false', async () => {
    let rejectConnect!: (err: Error) => void
    const startSession = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<BrowserCdpApiClient['startSession']>>>((_resolve, reject) => {
          rejectConnect = reject
        }),
    )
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
    })

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: makeContext(),
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // 1. Default auto-connect fires ONCE with forceRetry: false (respects CdpConnectionPool 60s decline cooldown)
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(startSession).toHaveBeenCalledWith({
      discoveredEndpointId: 'ep-local-chrome',
      profileId: 'local-chrome-discover',
      forceRetry: false,
    })

    // Full-pane centered approval state replaces BrowserCdpNewTabView completely (zero competing empty hint below!)
    const pendingState = container.querySelector('[data-browser-address-state="full-pane"]')
    expect(pendingState).not.toBeNull()
    expect(pendingState?.getAttribute('data-banner-kind')).toBe('approval-pending')
    expect(pendingState?.textContent).toContain('要允许远程调试吗？')
    expect(pendingState?.textContent).toContain('允许后自动继续')
    expect(container.querySelector('[data-browser-new-tab="true"]')).toBeNull()
    expect(container.textContent).not.toContain('在上方地址栏输入网址并回车即可')

    // 2. When Chrome declines (CDP_APPROVAL_DECLINED), stops cleanly with ZERO retry loop & shows centered guidance
    const declinedErr = Object.assign(new Error('CDP_APPROVAL_DECLINED'), {
      code: 'CDP_APPROVAL_DECLINED',
      status: 409,
    })
    await act(async () => {
      rejectConnect(declinedErr)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(startSession).toHaveBeenCalledTimes(1)
    const declinedState = container.querySelector('[data-browser-address-state="full-pane"]')
    expect(declinedState?.getAttribute('data-banner-kind')).toBe('approval-declined')
    expect(declinedState?.textContent).toContain('本机 Chrome 远程调试未获允许')
    expect(container.querySelector('[data-browser-new-tab="true"]')).toBeNull()

    // 3. Clicking 返回 cleanly returns to BrowserCdpNewTabView
    const backBtn = declinedState!.querySelector('[data-action="dismiss-address-banner"]') as HTMLButtonElement
    expect(backBtn).not.toBeNull()
    expect(backBtn.textContent).toContain('返回')
    await act(async () => {
      backBtn.click()
    })
    expect(container.querySelector('[data-browser-address-state="full-pane"]')).toBeNull()
    expect(container.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()

    // 4. Open toolbar [⋮] menu -> toggle 自动连接默认浏览器 OFF (persisted in localStorage)
    const settingsBtn = container.querySelector('[data-action="browser-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      settingsBtn.click()
    })
    const autoConnectSwitch = document.body.querySelector(
      '[data-action="toggle-auto-connect-default"]',
    ) as HTMLButtonElement
    expect(autoConnectSwitch).not.toBeNull()
    expect(autoConnectSwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      autoConnectSwitch.click()
    })
    expect(autoConnectSwitch.getAttribute('aria-checked')).toBe('false')
    expect(window.localStorage.getItem(AUTO_CONNECT_DEFAULT_BROWSER_STORAGE_KEY)).toBe('false')

    // 5. Fresh pane mounted when autoConnectDefault is false does NOT auto-connect on mount
    const apiDisabled = createMockApi({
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
    })
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'auto-connect-off-pane',
          context: makeContext(),
          apiClient: apiDisabled,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(apiDisabled.startSession).not.toHaveBeenCalled()
    expect(apiDisabled.discoverLocal).not.toHaveBeenCalled()
    expect(container.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()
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

    // 1. Bare domain `github.com` -> replaces New Tab with full-pane centered loading state + URL pill
    await typeAndPressEnter(container, 'github.com')
    const loadingState = container.querySelector('[data-browser-address-state="full-pane"]')
    expect(loadingState).not.toBeNull()
    expect(loadingState?.getAttribute('data-banner-kind')).toBe('loading')
    expect(loadingState?.textContent).toContain('正在启动/连接「隔离托管 Chrome 实例」')
    expect(loadingState?.querySelector('[data-address-target-url="true"]')?.textContent).toBe('https://github.com/')
    expect(container.querySelector('[data-browser-new-tab="true"]')).toBeNull()
    expect(startSession).toHaveBeenCalledWith({
      profileId: 'managed-isolated-chrome',
      forceRetry: true,
      initialUrl: 'https://github.com/',
    })

    // Resolve managed session startup -> transitions cleanly into live canvas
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
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'full-url-tab',
          context: makeContext({ profileId: 'managed-isolated-chrome' }),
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

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: makeContext(),
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
      await Promise.resolve()
    })

    await typeAndPressEnter(container, 'baidu.com/s?wd=1')
    expect(api.startSession).not.toHaveBeenCalled()
    expect(api.discoverLocal).not.toHaveBeenCalled()
    expect(api.createTarget).toHaveBeenCalledWith('bs-existing-local', 'https://baidu.com/s?wd=1')
    expect(container.querySelector('canvas')).not.toBeNull()
  })

  it('replaces New Tab with full-pane centered guidance when auto-discover finds no Chrome, supports 返回 back to New Tab, and launches managed Chrome on fallback click', async () => {
    const api = createMockApi({
      discoverLocal: vi.fn(async () => []),
      listTargets: vi.fn(async () => [
        { targetId: 't-gh', type: 'page', title: 'GitHub', url: 'https://github.com/', active: true },
      ]),
    })

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: makeContext(),
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
      await Promise.resolve()
    })

    // On initial mount with no running Chrome, stays calmly on New Tab view
    expect(container.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()
    expect(container.querySelector('[data-browser-address-state="full-pane"]')).toBeNull()

    await typeAndPressEnter(container, 'github.com')

    // Full-pane centered state REPLACES BrowserCdpNewTabView (no split-brain empty hint below!)
    const fullPane = container.querySelector('[data-browser-address-state="full-pane"]')
    expect(fullPane).not.toBeNull()
    expect(fullPane?.getAttribute('data-banner-kind')).toBe('no-chrome-found')
    expect(fullPane?.textContent).toContain('未检测到可连接的本机 Chrome')
    expect(fullPane?.querySelector('[data-address-target-url="true"]')?.textContent).toBe('https://github.com/')
    expect(container.querySelector('[data-browser-new-tab="true"]')).toBeNull()
    expect(container.textContent).not.toContain('在上方地址栏输入网址并回车即可')
    expect(api.startSession).not.toHaveBeenCalled()

    // Buttons prioritized: primary 重试连接, secondary 管理设备与账号, subtle fallback 使用隔离托管 Chrome, 返回
    expect(fullPane!.querySelector('[data-action="retry-address-open"]')).not.toBeNull()
    expect(fullPane!.querySelector('[data-action="banner-manage-devices-accounts"]')).not.toBeNull()
    const fallbackBtn = fullPane!.querySelector('[data-action="fallback-managed-chrome"]') as HTMLButtonElement
    expect(fallbackBtn).not.toBeNull()
    expect(fallbackBtn.textContent).toContain('使用隔离托管 Chrome')
    const backBtn = fullPane!.querySelector('[data-action="dismiss-address-banner"]') as HTMLButtonElement
    expect(backBtn).not.toBeNull()

    // Clicking 返回 cleanly restores New Tab view
    await act(async () => {
      backBtn.click()
    })
    expect(container.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()
    expect(container.querySelector('[data-browser-address-state="full-pane"]')).toBeNull()

    // Pressing Enter again and clicking 使用隔离托管 Chrome launches managed Chrome with the pending URL
    await typeAndPressEnter(container, 'github.com')
    const fallbackBtn2 = container.querySelector('[data-action="fallback-managed-chrome"]') as HTMLButtonElement
    await act(async () => {
      fallbackBtn2.click()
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

  it('allows switching to managed Chrome mid-flight while local Chrome approval is pending and shows compact overlay notice on live-session navigation errors', async () => {
    saveAutoConnectDefaultBrowser(false)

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
    const navigate = vi.fn(async () => {
      throw new Error('Target crashed')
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
      navigate,
      listTargets: vi.fn(async () => [
        { targetId: 't-local', type: 'page', title: 'Local Dev', url: 'http://localhost:57870/', active: true },
      ]),
    })

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: makeContext(),
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    await typeAndPressEnter(container, 'localhost:57870')
    expect(container.querySelector('[data-browser-address-state="full-pane"]')).not.toBeNull()
    expect(container.querySelector('[data-browser-new-tab="true"]')).toBeNull()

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

    // Late settlement of superseded auto-discover promise must be ignored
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
    expect((container.querySelector('.cxb-url-input input') as HTMLInputElement).value).toBe('http://localhost:57870/')

    // On an active session, a navigation error shows a compact overlay notice WITHOUT removing the live canvas!
    await typeAndPressEnter(container, 'example.com')
    expect(container.querySelector('canvas')).not.toBeNull()
    const overlay = container.querySelector('[data-browser-address-state="overlay"]')
    expect(overlay).not.toBeNull()
    expect(overlay?.textContent).toContain('Target crashed')
  })

  it('shows centered full-pane feedback for empty or invalid address bar input and clears it when typing', async () => {
    const api = createMockApi()

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: makeContext(),
          apiClient: api,
          disableWebSocket: true,
          initialProfiles: DEFAULT_TEST_PROFILES,
        }),
      )
    })

    await typeAndPressEnter(container, '   ')
    let stateEl = container.querySelector('[data-browser-address-state="full-pane"]')
    expect(stateEl?.getAttribute('data-banner-kind')).toBe('invalid-url')
    expect(stateEl?.textContent).toContain('请输入要打开的网址')
    expect(container.querySelector('[data-browser-new-tab="true"]')).toBeNull()
    expect(api.startSession).not.toHaveBeenCalled()

    await typeAndPressEnter(container, 'javascript:alert(1)')
    stateEl = container.querySelector('[data-browser-address-state="full-pane"]')
    expect(stateEl?.getAttribute('data-banner-kind')).toBe('invalid-url')
    expect(stateEl?.textContent).toContain('暂不支持此链接协议')

    // Editing URL input clears the invalid-url state and restores New Tab
    const input = container.querySelector('.cxb-url-input input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'github.com')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('[data-browser-address-banner="true"]')).toBeNull()
    expect(container.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()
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

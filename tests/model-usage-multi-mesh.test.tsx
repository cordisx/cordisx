import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { ModelUsagePage } from '../packages/cli/src/renderer/manager/pages/ModelUsagePage.js'
import type { UsageOverviewQuery, UsageOverviewResponse } from '../packages/cli/src/usage-overview-contracts.js'

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  getComputedStyle: globalThis.getComputedStyle,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => {
  Object.assign(globalThis, savedGlobals)
})

function attachDom(lang = 'zh-CN'): JSDOM {
  const dom = new JSDOM(`<!doctype html><html lang="${lang}"><body><div id="root"></div></body></html>`, {
    url: 'http://127.0.0.1:4310/manager/model-usage',
    pretendToBeVisual: true,
  })
  const attachEvent = function(this: EventTarget, name: string, listener: EventListenerOrEventListenerObject) {
    this.addEventListener(name.replace(/^on/u, ''), listener)
  }
  const detachEvent = function(this: EventTarget, name: string, listener: EventListenerOrEventListenerObject) {
    this.removeEventListener(name.replace(/^on/u, ''), listener)
  }
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    attachEvent: { configurable: true, value: attachEvent },
    detachEvent: { configurable: true, value: detachEvent },
    scrollIntoView: { configurable: true, value() {} },
  })
  Object.defineProperties(dom.window.Document.prototype, {
    attachEvent: { configurable: true, value: attachEvent },
    detachEvent: { configurable: true, value: detachEvent },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

function makeSnapshot(locale = 'zh-CN'): ManagerSnapshot {
  return {
    localization: { locale },
    plugins: [],
    navigation: { routes: [], pages: [] },
    settingsNavigationItems: [
      {
        id: 'conversations:web-chat',
        owner: 'conversations',
        title: '对话',
        pageTitle: '对话',
        icon: 'host:chat',
        disabled: false,
        route: { id: 'web-chat' },
      },
    ],
  } as unknown as ManagerSnapshot
}

function multiDeviceOverview(overrides: Partial<UsageOverviewResponse> = {}): UsageOverviewResponse {
  return {
    range: '7d',
    generatedAt: '2026-12-15T12:00:00.000Z',
    coverage: {
      observedSources: 10,
      scannedFiles: 10,
      skippedSources: 0,
      partial: true,
      runtimes: ['codex', 'claude-code'],
    },
    summary: {
      totalTokens: 6_000_000,
      inputTokens: 5_000_000,
      cachedInputTokens: 3_000_000,
      outputTokens: 1_000_000,
      reasoningTokens: 100_000,
      cacheHitRate: 0.6,
      sessionCount: 6,
      turnCount: 60,
      toolCallCount: 40,
      avgTokensPerTurn: 100_000,
      officialCost: { amount: 22.5, currency: 'USD', coverage: 'full', pricedTokens: 6_000_000, unpricedTokens: 0 },
      platformCost: null,
    },
    byDay: [
      {
        date: '2026-12-15',
        totalTokens: 6_000_000,
        inputTokens: 5_000_000,
        cachedInputTokens: 3_000_000,
        outputTokens: 1_000_000,
        turns: 60,
        sessions: 6,
        officialCost: { amount: 22.5, currency: 'USD', coverage: 'full', pricedTokens: 6_000_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    byModel: [
      {
        model: 'gpt-5.4',
        canonicalModel: 'gpt-5.4',
        providerIds: ['openai'],
        totalTokens: 3_500_000,
        inputTokens: 3_000_000,
        cachedInputTokens: 1_800_000,
        outputTokens: 500_000,
        reasoningTokens: 50_000,
        cacheHitRate: 0.6,
        turns: 35,
        sessions: 3,
        share: 3_500_000 / 6_000_000,
        officialCost: { amount: 12.0, currency: 'USD', coverage: 'full', pricedTokens: 3_500_000, unpricedTokens: 0 },
        platformCost: null,
      },
      {
        model: 'claude-sonnet-4-6',
        canonicalModel: 'claude-sonnet-4-6',
        providerIds: ['claude-code-local'],
        totalTokens: 2_500_000,
        inputTokens: 2_000_000,
        cachedInputTokens: 1_200_000,
        outputTokens: 500_000,
        reasoningTokens: 50_000,
        cacheHitRate: 0.6,
        turns: 25,
        sessions: 3,
        share: 2_500_000 / 6_000_000,
        officialCost: { amount: 10.5, currency: 'USD', coverage: 'full', pricedTokens: 2_500_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    byProvider: [
      {
        providerId: 'openai',
        label: 'Codex (OpenAI)',
        runtime: 'codex',
        totalTokens: 3_500_000,
        inputTokens: 3_000_000,
        cachedInputTokens: 1_800_000,
        outputTokens: 500_000,
        reasoningTokens: 50_000,
        cacheHitRate: 0.6,
        turns: 35,
        sessions: 3,
        share: 3_500_000 / 6_000_000,
        officialCost: { amount: 12.0, currency: 'USD', coverage: 'full', pricedTokens: 3_500_000, unpricedTokens: 0 },
        platformCost: null,
      },
      {
        providerId: 'claude-code-local',
        label: 'Claude Code',
        runtime: 'claude-code',
        totalTokens: 2_500_000,
        inputTokens: 2_000_000,
        cachedInputTokens: 1_200_000,
        outputTokens: 500_000,
        reasoningTokens: 50_000,
        cacheHitRate: 0.6,
        turns: 25,
        sessions: 3,
        share: 2_500_000 / 6_000_000,
        officialCost: { amount: 10.5, currency: 'USD', coverage: 'full', pricedTokens: 2_500_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    byProject: [
      {
        project: 'cordisx',
        cwd: '/workspace/cordisx',
        totalTokens: 6_000_000,
        inputTokens: 5_000_000,
        cachedInputTokens: 3_000_000,
        outputTokens: 1_000_000,
        cacheHitRate: 0.6,
        turns: 60,
        sessions: 6,
        share: 1,
        officialCost: { amount: 22.5, currency: 'USD', coverage: 'full', pricedTokens: 6_000_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    topSessions: [
      {
        sessionId: 'sess-gpu-1',
        providerId: 'claude-code-local',
        providerLabel: 'Claude Code',
        nodeId: 'node-gpu',
        nodeDisplayName: 'GPU Server',
        title: 'Train evaluation suite',
        model: 'claude-sonnet-4-6',
        canonicalModel: 'claude-sonnet-4-6',
        project: 'cordisx',
        cwd: '/srv/cordisx',
        totalTokens: 2_500_000,
        inputTokens: 2_000_000,
        cachedInputTokens: 1_200_000,
        outputTokens: 500_000,
        reasoningTokens: 50_000,
        turns: 25,
        toolCalls: 20,
        updatedAt: '2026-12-15T11:50:00.000Z',
        officialCost: { amount: 10.5, currency: 'USD', coverage: 'full', pricedTokens: 2_500_000, unpricedTokens: 0 },
        platformCost: null,
      },
      {
        sessionId: 'sess-mac-1',
        providerId: 'openai',
        providerLabel: 'Codex (OpenAI)',
        nodeId: 'node-mac',
        nodeDisplayName: 'MacBook Pro',
        title: 'Local PR review',
        model: 'gpt-5.4',
        canonicalModel: 'gpt-5.4',
        project: 'cordisx',
        cwd: '/workspace/cordisx',
        totalTokens: 1_500_000,
        inputTokens: 1_200_000,
        cachedInputTokens: 800_000,
        outputTokens: 300_000,
        reasoningTokens: 30_000,
        turns: 15,
        toolCalls: 12,
        updatedAt: '2026-12-15T11:30:00.000Z',
        officialCost: { amount: 5.5, currency: 'USD', coverage: 'full', pricedTokens: 1_500_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    availableFilters: {
      providers: [
        { id: 'openai', label: 'Codex (OpenAI)' },
        { id: 'claude-code-local', label: 'Claude Code' },
      ],
      models: ['gpt-5.4', 'claude-sonnet-4-6'],
      nodes: [
        { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, online: true },
        { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, online: true },
        { nodeId: 'node-legacy', displayName: 'Old Linux Box', isSelf: false, online: true },
        { nodeId: 'node-laptop', displayName: 'Sleep Laptop', isSelf: false, online: false },
      ],
    },
    nodeStatuses: [
      { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, status: 'ok' },
      { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, status: 'ok' },
      { nodeId: 'node-legacy', displayName: 'Old Linux Box', isSelf: false, status: 'unsupported', reason: 'HTTP_404' },
      { nodeId: 'node-laptop', displayName: 'Sleep Laptop', isSelf: false, status: 'offline', reason: 'PEER_OFFLINE' },
    ],
    ...overrides,
  }
}

describe('ModelUsagePage multi-select filters & multi-device Mesh UI', () => {
  it('supports multi-select toggling for models and providers, renders multi-device selector, device badges, and partial-node notice', async () => {
    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const calls: UsageOverviewQuery[] = []
    const navigate = vi.fn()
    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      calls.push(query)
      return multiDeviceOverview({ range: query.range })
    })

    try {
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('zh-CN')}
            router={{ navigate }}
            loadOverview={loadOverview}
          />,
        )
      })

      // Multi-device selector rendered when nodes.length > 1
      expect(container.querySelector('[data-usage-node-filter="true"] .t-select')).not.toBeNull()
      expect(container.querySelector('[data-usage-provider-filter="true"] .t-select')).not.toBeNull()
      expect(container.querySelector('[data-usage-model-filter="true"] .t-select')).not.toBeNull()

      // Non-blocking partial notice lists skipped unsupported & offline peers
      const notice = container.querySelector('[data-usage-partial-nodes-notice="true"]')
      expect(notice?.textContent).toContain('Old Linux Box')
      expect(notice?.textContent).toContain('版本较旧')
      expect(notice?.textContent).toContain('Sleep Laptop')
      expect(notice?.textContent).toContain('离线')

      // Multi-select models by clicking two rows sequentially
      await act(async () => {
        container.querySelector<HTMLTableRowElement>('[data-usage-model-row="gpt-5.4"]')?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d', models: ['gpt-5.4'] })

      await act(async () => {
        container.querySelector<HTMLTableRowElement>('[data-usage-model-row="claude-sonnet-4-6"]')?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d', models: ['gpt-5.4', 'claude-sonnet-4-6'] })
      expect(container.querySelector('[data-usage-clear-model="gpt-5.4"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-clear-model="claude-sonnet-4-6"]')).not.toBeNull()

      // Clicking gpt-5.4 row again removes only gpt-5.4 while keeping claude-sonnet-4-6
      await act(async () => {
        container.querySelector<HTMLTableRowElement>('[data-usage-model-row="gpt-5.4"]')?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d', models: ['claude-sonnet-4-6'] })

      // Switch to provider tab and multi-select two providers
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-dimension="provider"]')?.click()
      })
      await act(async () => {
        container.querySelector<HTMLTableRowElement>('[data-usage-provider-row="openai"]')?.click()
      })
      await act(async () => {
        container.querySelector<HTMLTableRowElement>('[data-usage-provider-row="claude-code-local"]')?.click()
      })
      expect(calls.at(-1)).toEqual({
        range: '7d',
        providerIds: ['openai', 'claude-code-local'],
        models: ['claude-sonnet-4-6'],
      })

      // Switch to Top Sessions tab -> shows compact device badges & routes remote session via mesh:<nodeId>:<providerId>
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-dimension="sessions"]')?.click()
      })
      expect(container.querySelector('[data-usage-session-node="node-gpu"]')?.textContent).toBe('GPU Server')
      expect(container.querySelector('[data-usage-session-node="node-mac"]')?.textContent).toBe('MacBook Pro')

      await act(async () => {
        container.querySelector<HTMLTableRowElement>('[data-usage-session-row="sess-gpu-1"]')?.click()
      })
      expect(navigate).toHaveBeenCalledWith({
        kind: 'manager-content',
        id: 'conversations:web-chat',
        reference: {
          id: 'web-chat-session',
          params: { providerId: 'mesh:node-gpu:claude-code-local', sessionId: 'sess-gpu-1' },
        },
      })

      // Clear all removes both providerIds and models
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-clear-all="true"]')?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d' })
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('hides the device selector and device badges when running on a single device with no paired peers', async () => {
    const dom = attachDom('en-US')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const singleOverview = multiDeviceOverview({
      availableFilters: {
        providers: [{ id: 'openai', label: 'Codex (OpenAI)' }],
        models: ['gpt-5.4'],
      },
      nodeStatuses: undefined,
    })

    try {
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('en-US')}
            loadOverview={async () => singleOverview}
          />,
        )
      })

      expect(container.querySelector('[data-usage-node-filter="true"]')).toBeNull()
      expect(container.querySelector('[data-usage-partial-nodes-notice="true"]')).toBeNull()

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-dimension="sessions"]')?.click()
      })
      expect(container.querySelector('[data-usage-session-node]')).toBeNull()
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })
})

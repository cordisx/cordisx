import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isManagerDocumentAddress,
  readManagerAddress,
} from '../packages/cli/src/independent-manager/manager-document-address.js'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { StandaloneSettingsNavigation } from '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
import { managerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { managerHeaderBackRoute } from '../packages/cli/src/renderer/manager/model/header-navigation.js'
import type { ManagerRoute } from '../packages/cli/src/renderer/manager/model/routes.js'
import { ModelUsagePage } from '../packages/cli/src/renderer/manager/pages/ModelUsagePage.js'
import { ModelUsagePricingPage } from '../packages/cli/src/renderer/manager/pages/ModelUsagePricingPage.js'
import { OFFICIAL_MODEL_PRICING_CATALOG } from '../packages/cli/src/local-history/usage-pricing.js'
import type {
  UsageOverviewQuery,
  UsageOverviewResponse,
  UsagePricingApiResponse,
  UsagePricingSettings,
} from '../packages/cli/src/usage-overview-contracts.js'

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

function usdCost(amount: number, pricedTokens: number) {
  return { amount, currency: 'USD', coverage: 'full' as const, pricedTokens, unpricedTokens: 0 }
}

function sampleOverview(overrides: Partial<UsageOverviewResponse> = {}): UsageOverviewResponse {
  return {
    range: '7d',
    generatedAt: '2026-12-15T12:00:00.000Z',
    coverage: {
      observedSources: 18,
      scannedFiles: 18,
      skippedSources: 0,
      partial: true,
      runtimes: ['codex', 'claude-code', 'agy'],
    },
    summary: {
      totalTokens: 12_418_920,
      inputTokens: 10_200_000,
      cachedInputTokens: 6_548_400,
      outputTokens: 2_218_920,
      reasoningTokens: 420_000,
      cacheHitRate: 0.642,
      sessionCount: 42,
      turnCount: 318,
      toolCallCount: 612,
      avgTokensPerTurn: 39_053,
      officialCost: usdCost(46.15, 12_418_920),
      platformCost: null,
    },
    byDay: [
      {
        date: '2026-12-13',
        totalTokens: 3_100_000,
        inputTokens: 2_600_000,
        cachedInputTokens: 1_500_000,
        outputTokens: 500_000,
        turns: 82,
        sessions: 11,
        officialCost: usdCost(10.63, 3_100_000),
        platformCost: null,
      },
      {
        date: '2026-12-14',
        totalTokens: 4_800_000,
        inputTokens: 3_900_000,
        cachedInputTokens: 2_600_000,
        outputTokens: 900_000,
        turns: 120,
        sessions: 16,
        officialCost: usdCost(17.85, 4_800_000),
        platformCost: null,
      },
      {
        date: '2026-12-15',
        totalTokens: 4_518_920,
        inputTokens: 3_700_000,
        cachedInputTokens: 2_448_400,
        outputTokens: 818_920,
        turns: 116,
        sessions: 15,
        officialCost: usdCost(17.67, 4_518_920),
        platformCost: null,
      },
    ],
    byModel: [
      {
        model: 'gpt-5.4',
        canonicalModel: 'gpt-5.4',
        providerIds: ['openai'],
        totalTokens: 7_418_920,
        inputTokens: 6_200_000,
        cachedInputTokens: 4_200_000,
        outputTokens: 1_218_920,
        reasoningTokens: 320_000,
        cacheHitRate: 4_200_000 / 6_200_000,
        turns: 190,
        sessions: 24,
        share: 7_418_920 / 12_418_920,
        officialCost: {
          amount: 24.33,
          currency: 'USD',
          coverage: 'full',
          pricedTokens: 7_418_920,
          unpricedTokens: 0,
          rate: {
            currency: 'USD',
            inputPerMillion: 2.5,
            cachedInputPerMillion: 0.25,
            outputPerMillion: 15,
            sourceLabel: 'OpenAI GPT-5.4',
          },
        },
        platformCost: null,
      },
      {
        model: 'claude-sonnet-4-6',
        canonicalModel: 'claude-sonnet-4-6',
        providerIds: ['claude-code-local'],
        totalTokens: 5_000_000,
        inputTokens: 4_000_000,
        cachedInputTokens: 2_348_400,
        outputTokens: 1_000_000,
        reasoningTokens: 100_000,
        cacheHitRate: 2_348_400 / 4_000_000,
        turns: 128,
        sessions: 18,
        share: 5_000_000 / 12_418_920,
        officialCost: {
          amount: 21.82,
          currency: 'USD',
          coverage: 'full',
          pricedTokens: 5_000_000,
          unpricedTokens: 0,
          rate: {
            currency: 'USD',
            inputPerMillion: 3,
            cachedInputPerMillion: 0.3,
            outputPerMillion: 15,
            sourceLabel: 'Anthropic Claude Sonnet 4.6',
          },
        },
        platformCost: null,
      },
    ],
    byProvider: [
      {
        providerId: 'openai',
        label: 'Codex (OpenAI)',
        runtime: 'codex',
        totalTokens: 7_418_920,
        inputTokens: 6_200_000,
        cachedInputTokens: 4_200_000,
        outputTokens: 1_218_920,
        reasoningTokens: 320_000,
        cacheHitRate: 4_200_000 / 6_200_000,
        turns: 190,
        sessions: 24,
        share: 7_418_920 / 12_418_920,
        officialCost: {
          amount: 24.33,
          currency: 'USD',
          coverage: 'full',
          pricedTokens: 7_418_920,
          unpricedTokens: 0,
        },
        platformCost: null,
      },
      {
        providerId: 'claude-code-local',
        label: 'Claude Code',
        runtime: 'claude-code',
        totalTokens: 5_000_000,
        inputTokens: 4_000_000,
        cachedInputTokens: 2_348_400,
        outputTokens: 1_000_000,
        reasoningTokens: 100_000,
        cacheHitRate: 2_348_400 / 4_000_000,
        turns: 128,
        sessions: 18,
        share: 5_000_000 / 12_418_920,
        officialCost: {
          amount: 21.82,
          currency: 'USD',
          coverage: 'full',
          pricedTokens: 5_000_000,
          unpricedTokens: 0,
        },
        platformCost: null,
      },
    ],
    byProject: [
      {
        project: 'cordisx',
        cwd: '/workspace/cordisx',
        totalTokens: 12_418_920,
        inputTokens: 10_200_000,
        cachedInputTokens: 6_548_400,
        outputTokens: 2_218_920,
        cacheHitRate: 0.642,
        turns: 318,
        sessions: 42,
        share: 1,
        officialCost: {
          amount: 46.15,
          currency: 'USD',
          coverage: 'full',
          pricedTokens: 12_418_920,
          unpricedTokens: 0,
        },
        platformCost: null,
      },
    ],
    topSessions: [
      {
        sessionId: 'sess-top-1',
        providerId: 'openai',
        providerLabel: 'Codex (OpenAI)',
        runtime: 'codex',
        title: 'Build usage overview page',
        model: 'gpt-5.4',
        canonicalModel: 'gpt-5.4',
        project: 'cordisx',
        cwd: '/workspace/cordisx',
        totalTokens: 2_450_000,
        inputTokens: 2_000_000,
        cachedInputTokens: 1_500_000,
        outputTokens: 450_000,
        reasoningTokens: 90_000,
        turns: 34,
        toolCalls: 68,
        updatedAt: '2026-12-15T11:45:00.000Z',
        officialCost: {
          amount: 8.38,
          currency: 'USD',
          coverage: 'full',
          pricedTokens: 2_450_000,
          unpricedTokens: 0,
        },
        platformCost: null,
      },
    ],
    availableFilters: {
      providers: [
        { id: 'openai', label: 'Codex (OpenAI)' },
        { id: 'claude-code-local', label: 'Claude Code' },
      ],
      models: ['gpt-5.4', 'claude-sonnet-4-6'],
    },
    ...overrides,
  }
}

describe('ModelUsagePage and Settings route integration', () => {
  it('registers /manager/model-usage as a top-level Settings route inside the Models group', async () => {
    expect(isManagerDocumentAddress('/manager/model-usage')).toBe(true)
    expect(readManagerAddress('/manager/model-usage')).toEqual({ kind: 'model-usage' })
    expect(managerHeaderBackRoute({ kind: 'model-usage' })).toBeUndefined()

    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const selected: ManagerRoute[] = []
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'model-usage' }}
            onSelect={route => selected.push(route)}
          />,
        )
      })
      const modelsGroup = container.querySelector('[aria-label="模型"]')
      expect(modelsGroup).not.toBeNull()
      const tabs = [...modelsGroup!.querySelectorAll<HTMLButtonElement>('[data-tab]')].map(el => ({
        tab: el.dataset.tab,
        label: el.textContent?.trim(),
        current: el.getAttribute('aria-current'),
      }))
      expect(tabs).toEqual([
        { tab: 'model-services', label: '模型服务', current: null },
        { tab: 'model-usage', label: '消耗概览', current: 'page' },
      ])
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('renders loading, populated KPI + SVG chart + multi-dimension switching, cross-filtering, and session open', async () => {
    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)

    let resolveInitial!: (value: UsageOverviewResponse) => void
    const calls: UsageOverviewQuery[] = []
    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      calls.push(query)
      if (calls.length === 1) {
        return await new Promise<UsageOverviewResponse>(resolve => {
          resolveInitial = resolve
        })
      }
      return sampleOverview({ range: query.range })
    })
    const navigate = vi.fn()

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

      // Initial loading state uses unified LoadingState
      expect(container.querySelector('[data-usage-loading="true"]')?.textContent).toContain('正在统计消耗数据…')

      await act(async () => {
        resolveInitial(sampleOverview())
      })

      // Unified Settings column contract & 5 KPI cards populated
      const pageEl = container.querySelector('[data-model-usage-page="true"]')
      expect(pageEl?.classList.contains('cxr-settings-column')).toBe(true)
      expect(container.querySelector('[data-usage-kpi="total"] .cxmu-kpi-value')?.textContent).toBe('12.42M')
      expect(container.querySelector('[data-usage-kpi="input"] .cxmu-kpi-pill')?.textContent).toContain('64.2%')
      expect(container.querySelector('[data-usage-kpi="output"] .cxmu-kpi-value')?.textContent).toBe('2.22M')
      expect(container.querySelector('[data-usage-kpi="cost"] .cxmu-kpi-value')?.textContent).toBe('$46.15')
      expect(container.querySelector('[data-usage-kpi="activity"] .cxmu-kpi-value')?.textContent).toContain('42')

      // SVG stacked bar chart rendered with hover tooltip
      const dayBar = container.querySelector('[data-usage-day-bar="2026-12-14"]') as SVGGElement | null
      expect(dayBar).not.toBeNull()
      await act(async () => {
        dayBar!.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
        dayBar!.dispatchEvent(new dom.window.FocusEvent('focus', { bubbles: true }))
      })
      expect(container.querySelector('[data-usage-chart-tooltip="true"]')?.textContent).toContain('2026-12-14')

      // Clicking a model row cross-filters and displays a clear chip
      const modelRow = container.querySelector('[data-usage-model-row="gpt-5.4"]') as HTMLTableRowElement
      expect(modelRow).not.toBeNull()
      await act(async () => {
        modelRow.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d', models: ['gpt-5.4'] })
      expect(container.querySelector('[data-usage-clear-model="gpt-5.4"]')?.textContent).toContain('gpt-5.4')

      // Clear filter chip restores unfiltered query
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-clear-all="true"]')?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d' })

      // Switch dimension tabs: provider -> project -> sessions
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-dimension="provider"]')?.click()
      })
      expect(container.querySelector('[data-usage-table="provider"]')?.textContent).toContain('Codex (OpenAI)')

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-dimension="project"]')?.click()
      })
      expect(container.querySelector('[data-usage-table="project"]')?.textContent).toContain('cordisx')

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-dimension="sessions"]')?.click()
      })
      const sessionRow = container.querySelector<HTMLTableRowElement>('[data-usage-session-row="sess-top-1"]')
      expect(sessionRow).not.toBeNull()
      await act(async () => {
        sessionRow!.click()
      })
      expect(navigate).toHaveBeenCalledWith({
        kind: 'manager-content',
        id: 'conversations:web-chat',
        reference: {
          id: 'web-chat-session',
          params: { providerId: 'openai', sessionId: 'sess-top-1' },
        },
      })

      // Switch time range to 30d
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-range="30d"]')?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '30d' })

      // SWR auto-revalidation on window focus without manual refresh button
      expect(container.querySelector('[data-usage-refresh="true"]')).toBeNull()
      const callsBeforeFocus = calls.length
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.Event('focus'))
      })
      expect(calls.length).toBe(callsBeforeFocus + 1)
      expect(container.querySelector('[data-usage-loading="true"]')).toBeNull()
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('renders unified EmptyState in empty and error states in English locale', async () => {
    const dom = attachDom('en-US')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)

    const emptyResponse = sampleOverview({
      summary: {
        totalTokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheHitRate: 0,
        sessionCount: 0,
        turnCount: 0,
        toolCallCount: 0,
        avgTokensPerTurn: 0,
        officialCost: null,
        platformCost: null,
      },
      byDay: [],
      byModel: [],
      byProvider: [],
      byProject: [],
      topSessions: [],
      availableFilters: { providers: [], models: [] },
    })

    let shouldFail = true
    const loadOverview = vi.fn(async () => {
      if (shouldFail) throw new Error('HTTP_503')
      return emptyResponse
    })

    try {
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('en-US')}
            loadOverview={loadOverview}
          />,
        )
      })
      expect(container.textContent).toContain('Failed to load')

      // Click Retry -> succeeds with empty state
      shouldFail = false
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-empty-action]')?.click()
      })
      expect(container.textContent).toContain('No data yet')
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('formats long gateway/FakeModel model prefixes cleanly while preserving full raw ID in tooltips and filters', async () => {
    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const rawTerra = 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-terra'
    const rawSol = 'fm-aiden::fm-1dfff787aee618c2e446c911/aiden/aiden-fengzili-4188/gpt-6.1-sol'
    const gatewayOverview = sampleOverview({
      byModel: [
        {
          model: rawTerra,
          canonicalModel: 'gpt-6.1-terra',
          providerIds: ['fm-aiden'],
          totalTokens: 600_000,
          inputTokens: 500_000,
          cachedInputTokens: 300_000,
          outputTokens: 100_000,
          reasoningTokens: 20_000,
          cacheHitRate: 0.6,
          turns: 12,
          sessions: 2,
          share: 0.6,
          officialCost: null,
          platformCost: null,
        },
        {
          model: rawSol,
          canonicalModel: 'gpt-6.1-sol',
          providerIds: ['fm-aiden'],
          totalTokens: 400_000,
          inputTokens: 320_000,
          cachedInputTokens: 160_000,
          outputTokens: 80_000,
          reasoningTokens: 0,
          cacheHitRate: 0.5,
          turns: 8,
          sessions: 2,
          share: 0.4,
          officialCost: null,
          platformCost: null,
        },
      ],
      availableFilters: {
        providers: [{ id: 'fm-aiden', label: 'fm-aiden' }],
        models: [rawTerra, rawSol],
      },
    })
    const calls: UsageOverviewQuery[] = []
    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      calls.push(query)
      return gatewayOverview
    })
    try {
      await act(async () => {
        root.render(<ModelUsagePage snapshot={makeSnapshot('zh-CN')} loadOverview={loadOverview} />)
      })
      const terraTitle = container.querySelector(`[data-usage-model-row="${rawTerra}"] .cxmu-cell-title`)
      const terraMeta = container.querySelector(`[data-usage-model-row="${rawTerra}"] .cxmu-cell-meta`)
      const solTitle = container.querySelector(`[data-usage-model-row="${rawSol}"] .cxmu-cell-title`)
      expect(terraTitle?.textContent).toBe('gpt-6.1-terra')
      expect(terraTitle?.getAttribute('title')).toBe(rawTerra)
      expect(terraMeta?.textContent).toBe('fm-aiden · aiden-local-fakemodel-admin')
      expect(solTitle?.textContent).toBe('gpt-6.1-sol')
      expect(solTitle?.getAttribute('title')).toBe(rawSol)

      // Model dropdown uses shared TDesign Select and displays clean placeholder
      const modelSelect = container.querySelector('[data-usage-model-filter="true"] .t-select')
      expect(modelSelect).not.toBeNull()
      expect(
        modelSelect?.textContent
          || container.querySelector<HTMLInputElement>('[data-usage-model-filter="true"] input')?.placeholder,
      )
        .toContain('全部模型')

      // Clicking row filters by exact raw model ID and shows clean chip label
      await act(async () => {
        container.querySelector<HTMLTableRowElement>(`[data-usage-model-row="${rawTerra}"]`)?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d', models: [rawTerra] })
      expect(container.querySelector(`[data-usage-clear-model="${rawTerra}"]`)?.textContent).toContain('gpt-6.1-terra')
      expect(container.querySelector(`[data-usage-clear-model="${rawTerra}"]`)?.getAttribute('title')).toBe(rawTerra)
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('merges same-name models across providers by default with expandable breakdown and renders dual official + platform costs', async () => {
    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const rawTerraA = 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-terra'
    const rawTerraB = 'fm-aiden::fm-1dfff787aee618c2e446c911/aiden/aiden-fengzili-4188/gpt-6.1-terra'

    const mergedOverview = sampleOverview({
      summary: {
        totalTokens: 2_000_000,
        inputTokens: 1_600_000,
        cachedInputTokens: 800_000,
        outputTokens: 400_000,
        reasoningTokens: 50_000,
        cacheHitRate: 0.5,
        sessionCount: 6,
        turnCount: 30,
        toolCallCount: 40,
        avgTokensPerTurn: 66_667,
        officialCost: {
          amount: 4.25,
          currency: 'USD',
          coverage: 'partial',
          pricedTokens: 500_000,
          unpricedTokens: 1_500_000,
        },
        platformCost: {
          amount: 18.6,
          currency: 'CNY',
          coverage: 'partial',
          pricedTokens: 1_500_000,
          unpricedTokens: 500_000,
        },
      },
      byModel: [
        {
          model: rawTerraA,
          canonicalModel: 'gpt-6.1-terra',
          providerIds: ['fm-aiden'],
          totalTokens: 1_000_000,
          inputTokens: 800_000,
          cachedInputTokens: 400_000,
          outputTokens: 200_000,
          reasoningTokens: 30_000,
          cacheHitRate: 0.5,
          turns: 16,
          sessions: 3,
          share: 0.5,
          officialCost: null,
          platformCost: {
            amount: 12.4,
            currency: 'CNY',
            coverage: 'full',
            pricedTokens: 1_000_000,
            unpricedTokens: 0,
            rate: {
              currency: 'CNY',
              inputPerMillion: 10,
              cachedInputPerMillion: 2,
              outputPerMillion: 30,
              sourceLabel: 'Aiden Gateway',
            },
          },
        },
        {
          model: rawTerraB,
          canonicalModel: 'gpt-6.1-terra',
          providerIds: ['aiden-local'],
          totalTokens: 500_000,
          inputTokens: 400_000,
          cachedInputTokens: 200_000,
          outputTokens: 100_000,
          reasoningTokens: 20_000,
          cacheHitRate: 0.5,
          turns: 8,
          sessions: 2,
          share: 0.25,
          officialCost: null,
          platformCost: {
            amount: 6.2,
            currency: 'CNY',
            coverage: 'full',
            pricedTokens: 500_000,
            unpricedTokens: 0,
            rate: {
              currency: 'CNY',
              inputPerMillion: 10,
              cachedInputPerMillion: 2,
              outputPerMillion: 30,
              sourceLabel: 'Aiden Gateway',
            },
          },
        },
        {
          model: 'gpt-5.4',
          canonicalModel: 'gpt-5.4',
          providerIds: ['openai'],
          totalTokens: 500_000,
          inputTokens: 400_000,
          cachedInputTokens: 200_000,
          outputTokens: 100_000,
          reasoningTokens: 0,
          cacheHitRate: 0.5,
          turns: 6,
          sessions: 1,
          share: 0.25,
          officialCost: {
            amount: 4.25,
            currency: 'USD',
            coverage: 'full',
            pricedTokens: 500_000,
            unpricedTokens: 0,
          },
          platformCost: null,
        },
      ],
      availableFilters: {
        providers: [
          { id: 'fm-aiden', label: 'fm-aiden' },
          { id: 'aiden-local', label: 'Aiden' },
          { id: 'openai', label: 'Codex (OpenAI)' },
        ],
        models: [rawTerraA, rawTerraB, 'gpt-5.4'],
      },
    })

    const calls: UsageOverviewQuery[] = []
    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      calls.push(query)
      return mergedOverview
    })

    try {
      await act(async () => {
        root.render(<ModelUsagePage snapshot={makeSnapshot('zh-CN')} loadOverview={loadOverview} />)
      })

      // Dual cost KPI renders official partial cost + platform pill
      expect(container.querySelector('[data-usage-kpi="cost"] .cxmu-kpi-value')?.textContent).toBe('~$4.25')
      expect(container.querySelector('[data-usage-kpi="cost"] .cxmu-kpi-pill--platform')?.textContent).toContain(
        '~¥18.60',
      )

      // Platform estimate column appears when platformCost is present
      expect(container.querySelector('[data-usage-table="model"] thead')?.textContent).toContain('官方预估')
      expect(container.querySelector('[data-usage-table="model"] thead')?.textContent).toContain('平台预估')

      // Merge toggle uses TDesign Switch, ON by default, and merges the two gpt-6.1-terra rows into one expandable parent row
      const mergeToggle = container.querySelector<HTMLButtonElement>('[data-usage-merge-models="true"]')
      expect(mergeToggle?.classList.contains('t-switch')).toBe(true)
      expect(mergeToggle?.classList.contains('t-is-checked')).toBe(true)

      const mergedRow = container.querySelector<HTMLTableRowElement>('[data-usage-merged-model-row="gpt-6.1-terra"]')
      expect(mergedRow).not.toBeNull()
      expect(mergedRow?.textContent).toContain('2 个来源')
      expect(mergedRow?.textContent).toContain('1.5M')
      expect(mergedRow?.querySelector('[data-usage-cost="official"]')?.textContent).toBe('—')
      expect(mergedRow?.querySelector('[data-usage-cost="platform"]')?.textContent).toBe('¥18.60')
      expect(container.querySelectorAll('[data-usage-model-subrow]')).toHaveLength(0)

      // Expanding merged row reveals 2 per-provider sub-rows, and clicking a sub-row filters by exact raw model ID
      await act(async () => {
        mergedRow!.click()
      })
      expect(container.querySelectorAll('[data-usage-model-subrow]')).toHaveLength(2)

      await act(async () => {
        container.querySelector<HTMLTableRowElement>(`[data-usage-model-subrow="${rawTerraB}"]`)?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d', models: [rawTerraB] })

      // Turning merge OFF renders all 3 individual raw model rows directly
      await act(async () => {
        mergeToggle!.click()
      })
      expect(mergeToggle?.classList.contains('t-is-checked')).toBe(false)
      expect(container.querySelector('[data-usage-merged-model-row="gpt-6.1-terra"]')).toBeNull()
      expect(container.querySelectorAll('[data-usage-model-row]')).toHaveLength(3)

      // Unpriced official cost cell shows actionable pricing-rules tooltip
      const unpricedOfficialCell = container.querySelector(
        `[data-usage-model-row="${rawTerraA}"] [data-usage-cost="official"]`,
      )
      expect(unpricedOfficialCell?.getAttribute('title')).toContain('gpt-6.1-terra')
      expect(unpricedOfficialCell?.getAttribute('title')).toContain('计价规则')
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('navigates to /manager/model-usage/pricing secondary page, lists unpriced models, saves alias overrides, manages platform rules, and searches catalog', async () => {
    expect(isManagerDocumentAddress('/manager/model-usage/pricing')).toBe(true)
    expect(readManagerAddress('/manager/model-usage/pricing')).toEqual({ kind: 'model-usage-pricing' })
    expect(managerAddress({ kind: 'model-usage-pricing' }, makeSnapshot('zh-CN'))).toBe('/manager/model-usage/pricing')
    expect(managerHeaderBackRoute({ kind: 'model-usage-pricing' })).toEqual({ kind: 'model-usage' })

    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const navigate = vi.fn()

    let pricingState: UsagePricingApiResponse = {
      officialCatalog: OFFICIAL_MODEL_PRICING_CATALOG,
      officialOverrides: [],
      platformRules: [
        {
          id: 'p-1',
          label: 'Aiden Gateway',
          providerId: 'fm-aiden',
          modelPattern: 'gpt-6.1-*',
          currency: 'CNY',
          inputPerMillion: 10,
          cachedInputPerMillion: 2,
          outputPerMillion: 30,
        },
      ],
      canEdit: true,
    }
    const savedPayloads: UsagePricingSettings[] = []
    const loadPricing = vi.fn(async () => pricingState)
    const savePricing = vi.fn(async (next: UsagePricingSettings) => {
      savedPayloads.push(next)
      pricingState = { ...pricingState, officialOverrides: next.officialOverrides, platformRules: next.platformRules }
      return pricingState
    })
    const recentUnpricedOverview = sampleOverview({
      byModel: [
        {
          model: 'fm-aiden::fm-111/aiden/gpt-6.1-sol',
          canonicalModel: 'gpt-6.1-sol',
          providerIds: ['fm-aiden'],
          totalTokens: 1_500_000,
          inputTokens: 1_200_000,
          cachedInputTokens: 600_000,
          outputTokens: 300_000,
          reasoningTokens: 0,
          cacheHitRate: 0.5,
          turns: 20,
          sessions: 4,
          share: 0.6,
          officialCost: null,
          platformCost: null,
        },
        {
          model: 'gemini-4-neon',
          canonicalModel: 'gemini-4-neon',
          providerIds: ['agy-local'],
          totalTokens: 1_000_000,
          inputTokens: 800_000,
          cachedInputTokens: 400_000,
          outputTokens: 200_000,
          reasoningTokens: 0,
          cacheHitRate: 0.5,
          turns: 10,
          sessions: 2,
          share: 0.4,
          officialCost: null,
          platformCost: null,
        },
      ],
    })

    try {
      // 1. ModelUsagePage top-right pricing button navigates to { kind: 'model-usage-pricing' }
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('zh-CN')}
            router={{ navigate }}
            loadOverview={async () => recentUnpricedOverview}
          />,
        )
      })
      const pricingBtn = container.querySelector<HTMLButtonElement>('[data-usage-pricing-entry="true"]')
      expect(pricingBtn).not.toBeNull()
      await act(async () => {
        pricingBtn!.click()
      })
      expect(navigate).toHaveBeenCalledWith({ kind: 'model-usage-pricing' })

      // 2. Render ModelUsagePricingPage directly
      await act(async () => {
        root.render(
          <ModelUsagePricingPage
            snapshot={makeSnapshot('zh-CN')}
            loadPricing={loadPricing}
            savePricing={savePricing}
            loadRecentUsage={async () => recentUnpricedOverview}
          />,
        )
      })

      // Unpriced models listed with 1-click Configure Price button & compact IconButton for add
      expect(container.querySelector('[data-usage-unpriced-model="gpt-6.1-sol"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-unpriced-model="gemini-4-neon"]')).not.toBeNull()
      expect(
        container.querySelector('[data-pricing-add-override="true"]')?.classList.contains('cxm-manager-icon-action'),
      ).toBe(true)

      // Click Configure Price for gpt-6.1-sol -> opens HostDialog pre-filled -> save alias override
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-configure-unpriced="gpt-6.1-sol"]')?.click()
      })
      const saveBtn = dom.window.document.body.querySelector<HTMLButtonElement>('[data-pricing-dialog-save="true"]')
      expect(saveBtn).not.toBeNull()
      await act(async () => {
        saveBtn!.click()
      })
      expect(savedPayloads).toHaveLength(1)
      expect(savedPayloads[0]!.officialOverrides).toHaveLength(1)
      expect(savedPayloads[0]!.officialOverrides[0]?.modelPattern).toBe('gpt-6.1-sol')
      expect(savedPayloads[0]!.officialOverrides[0]?.mode).toBe('alias')
      expect(container.querySelectorAll('[data-usage-override-row]')).toHaveLength(1)

      // Switch to Platform Rules tab -> verify existing platform rule & delete it
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="platform"]')?.click()
      })
      expect(container.querySelector('[data-usage-platform-row="p-1"]')?.textContent).toContain('Aiden Gateway')
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-delete-platform="p-1"]')?.click()
      })
      expect(savedPayloads.at(-1)?.platformRules).toHaveLength(0)

      // Switch to Official Catalog tab -> verify expanded Doubao / Qwen / Kimi / GLM / Gemini 3 catalog & search
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="catalog"]')?.click()
      })
      expect(container.querySelector('[data-usage-catalog-row="doubao-seed-1-6"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="openai-gpt-6-sol"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="openai-gpt-6-terra"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="google-gemini-4-neon"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="anthropic-claude-opus-5"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="deepseek-v4-pro"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="doubao-seed-2.1-pro"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="qwen4-max"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="kimi-k3.1-pro"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="glm-5"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="minimax-m3"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="qwen3-max"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="moonshot-kimi-k2"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="zhipu-glm-4.5"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-catalog-row="google-gemini-3-pro"]')).not.toBeNull()
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })
})

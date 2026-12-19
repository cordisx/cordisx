import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import type { UsageOverviewQuery, UsageOverviewResponse } from '../packages/cli/src/usage-overview-contracts.js'

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  ResizeObserver: globalThis.ResizeObserver,
  getComputedStyle: globalThis.getComputedStyle,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => {
  Object.assign(globalThis, savedGlobals)
})

interface ResizeController {
  setWidth(width: number): void
}

function attachDom(initialToolbarWidth = 980, lang = 'zh-CN'): { dom: JSDOM; resize: ResizeController } {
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

  let currentWidth = initialToolbarWidth
  const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>()

  class MockResizeObserver implements ResizeObserver {
    readonly #entry: { callback: ResizeObserverCallback; targets: Set<Element> }
    constructor(callback: ResizeObserverCallback) {
      this.#entry = { callback, targets: new Set() }
      observers.add(this.#entry)
    }
    observe(target: Element) {
      this.#entry.targets.add(target)
    }
    unobserve(target: Element) {
      this.#entry.targets.delete(target)
    }
    disconnect() {
      this.#entry.targets.clear()
      observers.delete(this.#entry)
    }
  }

  Object.defineProperties(dom.window.HTMLElement.prototype, {
    attachEvent: { configurable: true, value: attachEvent },
    detachEvent: { configurable: true, value: detachEvent },
    scrollIntoView: { configurable: true, value() {} },
    clientWidth: {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute('data-usage-toolbar-host')) return currentWidth
        return 0
      },
    },
    offsetWidth: {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains('cxmu-range-seat')) return 220
        if (this.hasAttribute('data-usage-progress-pill')) return 144
        if (this.hasAttribute('data-usage-toolbar-host')) return currentWidth
        return 0
      },
    },
  })
  Object.defineProperties(dom.window.Document.prototype, {
    attachEvent: { configurable: true, value: attachEvent },
    detachEvent: { configurable: true, value: detachEvent },
  })
  Object.defineProperty(dom.window, 'ResizeObserver', {
    configurable: true,
    value: MockResizeObserver,
  })

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: MockResizeObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  return {
    dom,
    resize: {
      setWidth(width: number) {
        currentWidth = width
        for (const entry of observers) {
          const entries = [...entry.targets].map(target => ({
            target,
            contentRect: {
              width,
              height: 34,
              top: 0,
              left: 0,
              right: width,
              bottom: 34,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            },
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
          })) as unknown as ResizeObserverEntry[]
          entry.callback(entries, {} as ResizeObserver)
        }
      },
    },
  }
}

function makeSnapshot(locale = 'zh-CN'): ManagerSnapshot {
  return {
    localization: { locale },
    plugins: [],
    navigation: { routes: [], pages: [] },
    settingsNavigationItems: [],
  } as unknown as ManagerSnapshot
}

function fullFiltersOverview(overrides: Partial<UsageOverviewResponse> = {}): UsageOverviewResponse {
  return {
    range: '7d',
    generatedAt: '2026-12-19T12:00:00.000Z',
    coverage: {
      observedSources: 12,
      scannedFiles: 12,
      skippedSources: 0,
      partial: false,
      runtimes: ['codex', 'claude-code', 'agy'],
    },
    summary: {
      totalTokens: 8_000_000,
      inputTokens: 6_500_000,
      cachedInputTokens: 4_000_000,
      outputTokens: 1_500_000,
      reasoningTokens: 200_000,
      cacheHitRate: 4_000_000 / 6_500_000,
      sessionCount: 16,
      turnCount: 92,
      toolCallCount: 140,
      avgTokensPerTurn: 86_957,
      officialCost: { amount: 30, currency: 'USD', coverage: 'full', pricedTokens: 8_000_000, unpricedTokens: 0 },
      platformCost: null,
    },
    byDay: [
      {
        date: '2026-12-19',
        totalTokens: 8_000_000,
        inputTokens: 6_500_000,
        cachedInputTokens: 4_000_000,
        outputTokens: 1_500_000,
        turns: 92,
        sessions: 16,
        officialCost: { amount: 30, currency: 'USD', coverage: 'full', pricedTokens: 8_000_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    byModel: [
      {
        model: 'gpt-5.4',
        canonicalModel: 'gpt-5.4',
        providerIds: ['openai'],
        totalTokens: 5_000_000,
        inputTokens: 4_000_000,
        cachedInputTokens: 2_500_000,
        outputTokens: 1_000_000,
        reasoningTokens: 120_000,
        cacheHitRate: 0.625,
        turns: 55,
        sessions: 10,
        share: 0.625,
        officialCost: { amount: 18, currency: 'USD', coverage: 'full', pricedTokens: 5_000_000, unpricedTokens: 0 },
        platformCost: null,
      },
      {
        model: 'claude-sonnet-4-6',
        canonicalModel: 'claude-sonnet-4-6',
        providerIds: ['claude-code-local'],
        totalTokens: 3_000_000,
        inputTokens: 2_500_000,
        cachedInputTokens: 1_500_000,
        outputTokens: 500_000,
        reasoningTokens: 80_000,
        cacheHitRate: 0.6,
        turns: 37,
        sessions: 6,
        share: 0.375,
        officialCost: { amount: 12, currency: 'USD', coverage: 'full', pricedTokens: 3_000_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    byProvider: [
      {
        providerId: 'openai',
        label: 'Codex (OpenAI)',
        runtime: 'codex',
        totalTokens: 5_000_000,
        inputTokens: 4_000_000,
        cachedInputTokens: 2_500_000,
        outputTokens: 1_000_000,
        reasoningTokens: 120_000,
        cacheHitRate: 0.625,
        turns: 55,
        sessions: 10,
        share: 0.625,
        officialCost: { amount: 18, currency: 'USD', coverage: 'full', pricedTokens: 5_000_000, unpricedTokens: 0 },
        platformCost: null,
      },
      {
        providerId: 'claude-code-local',
        label: 'Claude Code',
        runtime: 'claude-code',
        totalTokens: 3_000_000,
        inputTokens: 2_500_000,
        cachedInputTokens: 1_500_000,
        outputTokens: 500_000,
        reasoningTokens: 80_000,
        cacheHitRate: 0.6,
        turns: 37,
        sessions: 6,
        share: 0.375,
        officialCost: { amount: 12, currency: 'USD', coverage: 'full', pricedTokens: 3_000_000, unpricedTokens: 0 },
        platformCost: null,
      },
    ],
    byProject: [],
    topSessions: [],
    availableFilters: {
      nodes: [
        { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, online: true },
        { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, online: true },
      ],
      runtimes: [
        { id: 'codex', label: 'Codex' },
        { id: 'claude-code', label: 'Claude Code' },
        { id: 'agy', label: 'Antigravity' },
      ],
      providers: [
        { id: 'openai', label: 'Codex (OpenAI)' },
        { id: 'claude-code-local', label: 'Claude Code' },
      ],
      models: ['gpt-5.4', 'claude-sonnet-4-6'],
    },
    ...overrides,
  }
}

describe('ModelUsagePage top filter toolbar', () => {
  it('enforces single-row layout and container-query icon-only collapse rules in toolbar stylesheet', () => {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url))
    const toolbarCss = readFileSync(
      path.join(repoRoot, 'packages/cli/src/renderer/manager/manager-model-usage-toolbar.css'),
      'utf8',
    )
    expect(toolbarCss).toContain('container-name: cxmu-toolbar;')
    expect(toolbarCss).toContain('container-type: inline-size;')
    expect(toolbarCss).toMatch(/\.cxmu-toolbar\s*\{[^}]*flex-wrap:\s*nowrap;/su)
    expect(toolbarCss).toMatch(/\.cxmu-toolbar-leading\s*\{[^}]*flex-wrap:\s*nowrap;/su)
    expect(toolbarCss).toMatch(/\.cxmu-toolbar-controls\s*\{[^}]*flex-wrap:\s*nowrap;/su)
    expect(toolbarCss).toContain('[data-toolbar-density="icon"]')
    expect(toolbarCss).toContain('@container cxmu-toolbar (max-width: 870px)')
    expect(toolbarCss).toContain('@container cxmu-toolbar (max-width: 1015px)')
    expect(toolbarCss).toMatch(
      /\.cxmu-select-wrap\s+\.t-tag-input\s+\.t-input__prefix:not\(\.t-input__prefix-icon\):empty\s*\{[^}]*display:\s*none;/su,
    )
    expect(toolbarCss).toMatch(
      /\.cxmu-select-wrap\s+\.t-tag-input\s+\.t-input__inner\s*\{[^}]*text-align:\s*left;/su,
    )
    expect(toolbarCss).toMatch(
      /\.cxmu-select-wrap\s+\.t-tag-input\.t-is-empty\s+\.t-input__inner\s*\{[^}]*margin-left:\s*0;/su,
    )
    expect(toolbarCss).toMatch(
      /\.cxmu-select-wrap\s+\.t-tag-input\s+\.t-input__inner\.t-input--soft-hidden\s*\{[^}]*flex:\s*0 0 0;/su,
    )
  })

  it('keeps USAGE_FILTER_FULL_WIDTHS in lockstep with CSS trigger widths and switches to icon before truncation', async () => {
    const { dom } = attachDom(1000, 'zh-CN')
    try {
      const repoRoot = fileURLToPath(new URL('..', import.meta.url))
      const toolbarCss = readFileSync(
        path.join(repoRoot, 'packages/cli/src/renderer/manager/manager-model-usage-toolbar.css'),
        'utf8',
      )
      const { USAGE_FILTER_FULL_WIDTHS, resolveUsageToolbarDensity } = await import(
        '../packages/cli/src/renderer/manager/pages/model-usage/UsageFilterToolbar.js'
      )
      for (const [kind, width] of Object.entries(USAGE_FILTER_FULL_WIDTHS)) {
        expect(toolbarCss).toMatch(
          new RegExp(
            `\\.cxmu-select-wrap--${kind}\\s*\\{[^}]*width:\\s*${width}px;[^}]*min-width:\\s*${width}px;`,
            'su',
          ),
        )
      }

      const fourFilters = ['node', 'runtime', 'provider', 'model'] as const
      const fullRequiredNoPill = 220 + 10
        + fourFilters.reduce((sum, kind) => sum + USAGE_FILTER_FULL_WIDTHS[kind], 0)
        + 34 + 4 * 6
      expect(
        resolveUsageToolbarDensity({
          toolbarWidth: 1000,
          rangeWidth: 220,
          showProgressPill: false,
          fullProgressWidth: 0,
          compactProgressWidth: 0,
          visibleFilters: fourFilters,
          hasPricingAction: true,
        }),
      ).toBe('full')
      expect(
        resolveUsageToolbarDensity({
          toolbarWidth: fullRequiredNoPill,
          rangeWidth: 220,
          showProgressPill: false,
          fullProgressWidth: 0,
          compactProgressWidth: 0,
          visibleFilters: fourFilters,
          hasPricingAction: true,
        }),
      ).toBe('full')
      expect(
        resolveUsageToolbarDensity({
          toolbarWidth: fullRequiredNoPill - 1,
          rangeWidth: 220,
          showProgressPill: false,
          fullProgressWidth: 0,
          compactProgressWidth: 0,
          visibleFilters: fourFilters,
          hasPricingAction: true,
        }),
      ).toBe('icon')
    } finally {
      dom.window.close()
    }
  })

  it('resolves toolbar density progressively from full -> compact-status -> icon based on available width', async () => {
    const { dom } = attachDom(1000, 'zh-CN')
    try {
      const { resolveUsageToolbarDensity } = await import(
        '../packages/cli/src/renderer/manager/pages/model-usage/UsageFilterToolbar.js'
      )
      const fourFilters = ['node', 'runtime', 'provider', 'model'] as const
      // Wide enough for 4 full dropdowns + full progress pill
      expect(
        resolveUsageToolbarDensity({
          toolbarWidth: 1020,
          rangeWidth: 220,
          showProgressPill: true,
          fullProgressWidth: 140,
          compactProgressWidth: 56,
          visibleFilters: fourFilters,
          hasPricingAction: true,
        }),
      ).toBe('full')

      // Tight for full progress pill, fits cleanly once status pill compacts to 1/5
      expect(
        resolveUsageToolbarDensity({
          toolbarWidth: 940,
          rangeWidth: 220,
          showProgressPill: true,
          fullProgressWidth: 140,
          compactProgressWidth: 56,
          visibleFilters: fourFilters,
          hasPricingAction: true,
        }),
      ).toBe('compact-status')

      // Too tight for 4 full dropdown labels on 1 row -> collapses dropdowns to icon-only buttons
      expect(
        resolveUsageToolbarDensity({
          toolbarWidth: 760,
          rangeWidth: 220,
          showProgressPill: true,
          fullProgressWidth: 140,
          compactProgressWidth: 56,
          visibleFilters: fourFilters,
          hasPricingAction: true,
        }),
      ).toBe('icon')

      // With only 2 filters, 760px still easily fits full labels!
      expect(
        resolveUsageToolbarDensity({
          toolbarWidth: 760,
          rangeWidth: 220,
          showProgressPill: false,
          fullProgressWidth: 0,
          compactProgressWidth: 0,
          visibleFilters: ['node', 'runtime'],
          hasPricingAction: true,
        }),
      ).toBe('full')
    } finally {
      dom.window.close()
    }
  })

  it('renders a distinct semantic leading HostIcon SVG on every toolbar dropdown with accessible tooltips', async () => {
    const { dom } = attachDom(1000, 'zh-CN')
    const [{ createRoot }, { ModelUsagePage }] = await Promise.all([
      import('react-dom/client'),
      import('../packages/cli/src/renderer/manager/pages/ModelUsagePage.js'),
    ])
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const navigate = vi.fn()

    try {
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('zh-CN')}
            router={{ navigate }}
            loadOverview={async () => fullFiltersOverview()}
          />,
        )
      })

      const toolbar = container.querySelector('[data-usage-toolbar="true"]')
      expect(toolbar?.getAttribute('data-toolbar-density')).toBe('full')

      const filterSpecs = [
        { attr: 'data-usage-node-filter', iconKey: 'host:monitor', expectedLabel: '设备：全部设备' },
        { attr: 'data-usage-runtime-filter', iconKey: 'runtime', expectedLabel: 'Runtime：全部 Runtime' },
        { attr: 'data-usage-provider-filter', iconKey: 'host:model-services', expectedLabel: '服务商：全部服务商' },
        { attr: 'data-usage-model-filter', iconKey: 'models-read', expectedLabel: '模型：全部模型' },
      ] as const

      const renderedIconKeys = new Set<string>()
      for (const spec of filterSpecs) {
        const wrap = container.querySelector<HTMLElement>(`[${spec.attr}="true"]`)
        expect(wrap).not.toBeNull()
        expect(wrap?.getAttribute('title')).toBe(spec.expectedLabel)

        const input = wrap?.querySelector<HTMLInputElement>('input')
        expect(input?.getAttribute('aria-label')).toBe(spec.expectedLabel)

        const prefixIcon = wrap?.querySelector('.t-input__prefix-icon .cordisx-host-icon')
        expect(prefixIcon).not.toBeNull()
        expect(prefixIcon?.getAttribute('data-host-icon-key')).toBe(spec.iconKey)
        expect(prefixIcon?.querySelector('svg')).not.toBeNull()
        renderedIconKeys.add(spec.iconKey)
      }
      expect(renderedIconKeys.size).toBe(4)
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('collapses dropdowns cleanly to icon-only buttons when narrow, opens full menu on click, updates selection & active badge', async () => {
    const { dom, resize } = attachDom(1000, 'zh-CN')
    const [{ createRoot }, { ModelUsagePage }] = await Promise.all([
      import('react-dom/client'),
      import('../packages/cli/src/renderer/manager/pages/ModelUsagePage.js'),
    ])
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const calls: UsageOverviewQuery[] = []
    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      calls.push(query)
      return fullFiltersOverview({ range: query.range })
    })

    try {
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('zh-CN')}
            router={{ navigate: vi.fn() }}
            loadOverview={loadOverview}
          />,
        )
      })

      const toolbar = container.querySelector('[data-usage-toolbar="true"]')
      expect(toolbar?.getAttribute('data-toolbar-density')).toBe('full')

      // Shrink viewport / split pane to 560px -> switches to icon-only density on 1 row
      await act(async () => {
        resize.setWidth(560)
      })
      expect(toolbar?.getAttribute('data-toolbar-density')).toBe('icon')
      expect(toolbar?.getAttribute('data-toolbar-measured')).toBe('true')

      const runtimeWrap = container.querySelector<HTMLElement>('[data-usage-runtime-filter="true"]')
      expect(runtimeWrap?.getAttribute('data-compact')).toBe('icon')
      expect(runtimeWrap?.getAttribute('title')).toBe('Runtime：全部 Runtime')
      expect(runtimeWrap?.querySelector('.t-input__prefix-icon svg')).not.toBeNull()

      // Clicking the collapsed icon-only dropdown opens the full TDesign popup menu
      const triggerInput = runtimeWrap?.querySelector<HTMLInputElement>('input')
      expect(triggerInput).not.toBeNull()
      await act(async () => {
        triggerInput!.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }))
        triggerInput!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      })

      // Select "Claude Code" from the full popup menu
      const options = [
        ...dom.window.document.querySelectorAll<HTMLElement>('.cxmu-filter-select-popup .t-select-option'),
      ]
      const claudeOption = options.find(el => el.textContent?.includes('Claude Code'))
      expect(claudeOption).toBeDefined()
      await act(async () => {
        claudeOption!.click()
      })

      // Query updates, active count badge displays "1", and tooltip reflects the selected runtime
      expect(calls.at(-1)).toEqual({ range: '7d', runtimes: ['claude-code'] })
      expect(runtimeWrap?.getAttribute('data-usage-filter-active')).toBe('true')
      expect(runtimeWrap?.getAttribute('title')).toBe('Runtime：Claude Code')
      expect(runtimeWrap?.querySelector('[data-usage-filter-count="runtime"]')?.textContent).toBe('1')
      expect(container.querySelector('[data-usage-clear-runtime="claude-code"]')).not.toBeNull()
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('compacts multi-node progress status pill to X/Y with full tooltip when space is tight', async () => {
    const { dom } = attachDom(940, 'zh-CN')
    const [{ createRoot }, { ModelUsagePage }] = await Promise.all([
      import('react-dom/client'),
      import('../packages/cli/src/renderer/manager/pages/ModelUsagePage.js'),
    ])
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    let resolveMac!: (res: UsageOverviewResponse) => void
    const nodes = [
      { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, online: true },
      { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, online: true },
      { nodeId: 'node-box', displayName: 'Linux Box', isSelf: false, online: true },
    ]

    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      if (query.range === '7d' && query.nodeIds?.[0] === 'self') {
        return await new Promise<UsageOverviewResponse>(resolve => {
          resolveMac = resolve
        })
      }
      // Keep remote peers pending so the progress pill remains visible
      return await new Promise<UsageOverviewResponse>(() => {})
    })

    try {
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('zh-CN')}
            router={{ navigate: vi.fn() }}
            loadOverview={loadOverview}
            progressive
          />,
        )
      })

      await act(async () => {
        resolveMac(fullFiltersOverview({ availableFilters: { ...fullFiltersOverview().availableFilters, nodes } }))
      })

      const toolbar = container.querySelector('[data-usage-toolbar="true"]')
      expect(toolbar?.getAttribute('data-toolbar-density')).toBe('compact-status')

      const pill = container.querySelector<HTMLElement>('[data-usage-progress-pill="true"]')
      expect(pill).not.toBeNull()
      expect(pill?.getAttribute('title')).toContain('已汇总 1/3 台设备')
      expect(pill?.getAttribute('aria-label')).toContain('已汇总 1/3 台设备')
      expect(pill?.querySelector('.cxmu-progress-text-compact')?.textContent).toBe('1/3')
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })
})

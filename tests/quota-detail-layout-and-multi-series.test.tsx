import { readFileSync } from 'node:fs'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QuotaHistoryPoint, RuntimeProfileSummary } from '../packages/cli/src/quota/types.js'
import {
  alignSeriesCycles,
  analyzeQuotaWindowCycles,
  groupHistorySeriesByInterval,
  resolveQuotaIntervalBucket,
} from '../packages/cli/src/renderer/manager/components/quota-history-cycles.js'
import { QuotaHistoryChart } from '../packages/cli/src/renderer/manager/components/QuotaHistoryChart.js'
import { RuntimeSubscriptionDetailPage } from '../packages/cli/src/renderer/manager/pages/model-catalog/RuntimeSubscriptionDetailPage.js'
import { reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({
  HostIcon: ({ token }: { readonly token: string }) => <span data-host-icon={token} />,
}))

const globals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => {
  Object.assign(globalThis, globals)
  vi.restoreAllMocks()
})

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:19646/',
  })
  const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0)
  const caf = (id: number) => dom.window.clearTimeout(id)
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

const agyHistoryPoints: readonly QuotaHistoryPoint[] = [
  {
    fetchedAt: '2026-12-10T08:00:00Z',
    windows: [
      {
        id: 'gemini-weekly',
        label: 'Gemini · 7d',
        usedPercent: 18,
        windowSeconds: 604_800,
        resetAt: '2026-12-15T08:00:00Z',
      },
      {
        id: '3p-weekly',
        label: 'Claude/GPT · 7d',
        usedPercent: 5,
        windowSeconds: 604_800,
        resetAt: '2026-12-15T08:00:00Z',
      },
      {
        id: 'gemini-5h',
        label: 'Gemini · 5h',
        usedPercent: 12,
        windowSeconds: 18_000,
        resetAt: '2026-12-10T11:00:00Z',
      },
      {
        id: '3p-5h',
        label: 'Claude/GPT · 5h',
        usedPercent: 0,
        windowSeconds: 18_000,
      },
    ],
  },
  {
    fetchedAt: '2026-12-14T08:00:00Z',
    windows: [
      {
        id: 'gemini-weekly',
        label: 'Gemini · 7d',
        usedPercent: 62,
        windowSeconds: 604_800,
        resetAt: '2026-12-15T08:00:00Z',
      },
      {
        id: '3p-weekly',
        label: 'Claude/GPT · 7d',
        usedPercent: 20,
        windowSeconds: 604_800,
        resetAt: '2026-12-15T08:00:00Z',
      },
      {
        id: 'gemini-5h',
        label: 'Gemini · 5h',
        usedPercent: 30,
        windowSeconds: 18_000,
        resetAt: '2026-12-14T11:00:00Z',
      },
      {
        id: '3p-5h',
        label: 'Claude/GPT · 5h',
        usedPercent: 0,
        windowSeconds: 18_000,
      },
    ],
  },
  {
    fetchedAt: '2026-12-20T08:00:00Z',
    windows: [
      {
        id: 'gemini-weekly',
        label: 'Gemini · 7d',
        usedPercent: 10,
        windowSeconds: 604_800,
        resetAt: '2026-12-25T08:00:00Z',
      },
      {
        id: '3p-weekly',
        label: 'Claude/GPT · 7d',
        usedPercent: 0,
        windowSeconds: 604_800,
      },
      {
        id: 'gemini-5h',
        label: 'Gemini · 5h',
        usedPercent: 14,
        windowSeconds: 18_000,
        resetAt: '2026-12-20T12:00:00Z',
      },
      {
        id: '3p-5h',
        label: 'Claude/GPT · 5h',
        usedPercent: 0,
        windowSeconds: 18_000,
      },
    ],
  },
  {
    fetchedAt: '2026-12-22T08:00:00Z',
    windows: [
      {
        id: 'gemini-weekly',
        label: 'Gemini · 7d',
        usedPercent: 28,
        windowSeconds: 604_800,
        resetAt: '2026-12-25T08:00:00Z',
      },
      {
        id: '3p-weekly',
        label: 'Claude/GPT · 7d',
        usedPercent: 0,
        windowSeconds: 604_800,
      },
      {
        id: 'gemini-5h',
        label: 'Gemini · 5h',
        usedPercent: 22,
        windowSeconds: 18_000,
        resetAt: '2026-12-22T12:00:00Z',
      },
      {
        id: '3p-5h',
        label: 'Claude/GPT · 5h',
        usedPercent: 0,
        windowSeconds: 18_000,
      },
    ],
  },
]

const agyActiveWindows = [
  {
    id: 'gemini-weekly',
    label: 'Gemini · 7d',
    usedPercent: 28,
    remainingPercent: 72,
    windowSeconds: 604_800,
    resetAt: '2026-12-25T08:00:00Z',
  },
  {
    id: 'gemini-5h',
    label: 'Gemini · 5h',
    usedPercent: 22,
    remainingPercent: 78,
    windowSeconds: 18_000,
    resetAt: '2026-12-22T12:00:00Z',
  },
  {
    id: '3p-weekly',
    label: 'Claude/GPT · 7d',
    usedPercent: 0,
    remainingPercent: 100,
    windowSeconds: 604_800,
  },
  {
    id: '3p-5h',
    label: 'Claude/GPT · 5h',
    usedPercent: 0,
    remainingPercent: 100,
    windowSeconds: 18_000,
  },
] as const

describe('interval bucketing and cycle alignment', () => {
  it('groups same-interval series into 7d and 5h buckets with suffix fallback', () => {
    expect(resolveQuotaIntervalBucket({ id: 'a', label: 'Gemini · 7d' }).key).toBe('7d')
    expect(resolveQuotaIntervalBucket({ id: 'b', label: 'Claude/GPT · 7d', windowSeconds: 604_800 }).key).toBe('7d')
    expect(resolveQuotaIntervalBucket({ id: 'c', label: 'Agent Plan · 30d', windowSeconds: 2_592_000 }).key).toBe(
      '30d',
    )
    expect(resolveQuotaIntervalBucket({ id: 'd', label: 'Rolling · 5h', windowSeconds: 18_010 }).key).toBe('5h')

    const buckets = groupHistorySeriesByInterval(agyHistoryPoints, agyActiveWindows)
    expect(buckets.map(b => b.key)).toEqual(['7d', '5h'])
    expect(buckets[0]?.series.map(s => s.seriesName)).toEqual(['Gemini', 'Claude/GPT'])
    expect(buckets[1]?.series.map(s => s.seriesName)).toEqual(['Gemini', 'Claude/GPT'])
  })

  it('aligns current cycles across active and idle series into one grouped column', () => {
    const gemini = analyzeQuotaWindowCycles(
      agyHistoryPoints,
      'gemini-weekly',
      agyActiveWindows[0],
      Date.parse('2026-12-22T08:00:00Z'),
    )!
    const thirdParty = analyzeQuotaWindowCycles(
      agyHistoryPoints,
      '3p-weekly',
      agyActiveWindows[2],
      Date.parse('2026-12-22T08:00:00Z'),
    )!
    const columns = alignSeriesCycles(
      [
        {
          seriesId: 'gemini-weekly',
          seriesName: 'Gemini',
          color: '#16a34a',
          windowSeconds: 604_800,
          cycles: gemini.cycles,
        },
        {
          seriesId: '3p-weekly',
          seriesName: 'Claude/GPT',
          color: '#2563eb',
          windowSeconds: 604_800,
          cycles: thirdParty.cycles,
        },
      ],
      604_800,
    )
    const current = columns.at(-1)!
    expect(current.isCurrent).toBe(true)
    expect(current.entries.map(e => e.seriesName)).toEqual(['Gemini', 'Claude/GPT'])
  })
})

describe('QuotaHistoryChart multi-series and single-series rendering', () => {
  it('combines Gemini + Claude/GPT in one 7d chart and one 5h chart with shared hover readout', async () => {
    const dom = setupDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    await act(async () => {
      root.render(
        <QuotaHistoryChart
          points={agyHistoryPoints}
          activeWindows={agyActiveWindows}
          zh={true}
          locale="zh-CN"
        />,
      )
    })

    const doc = dom.window.document
    const tabs = [...doc.querySelectorAll('[data-quota-interval-tab]')]
    expect(tabs.map(t => t.textContent?.trim())).toEqual(['7d', '5h'])

    const wrap = doc.querySelector('[data-quota-history-chart="true"]')!
    expect(wrap.getAttribute('data-quota-interval')).toBe('7d')
    expect(wrap.getAttribute('data-quota-series-count')).toBe('2')

    // Grouped side-by-side color-coded bars
    expect(doc.querySelectorAll('[data-cycle-grouped="true"]').length).toBeGreaterThanOrEqual(2)
    expect(doc.querySelector('[data-cycle-series-bar="gemini-weekly"] rect')?.getAttribute('fill')).toBe('#16a34a')
    expect(doc.querySelector('[data-cycle-series-bar="3p-weekly"] rect')?.getAttribute('fill')).toBe('#2563eb')

    // Overlaid trend paths on ONE shared SVG time axis
    expect(doc.querySelector('[data-quota-trend-series="gemini-weekly"]')).not.toBeNull()
    expect(doc.querySelector('[data-quota-trend-series="3p-weekly"]')).not.toBeNull()
    expect(doc.querySelector('[data-quota-forecast-line="true"]')).not.toBeNull()

    // Legend lists both series with burn rate
    const legendText = doc.querySelector('.cxq-history-legend')?.textContent ?? ''
    expect(legendText).toContain('Gemini')
    expect(legendText).toContain('Claude/GPT')

    // Hovering a Gemini point shows shared readout for BOTH series at the same timestamp
    const geminiPoint = doc.querySelector('[data-quota-series-point="gemini-weekly"]')!
    await act(async () => {
      geminiPoint.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
    })
    const tooltipText = doc.querySelector('[data-quota-history-tooltip="true"]')?.textContent ?? ''
    expect(tooltipText).toContain('Gemini')
    expect(tooltipText).toContain('Claude/GPT')

    // Switch to 5h interval tab
    const tab5h = doc.querySelector<HTMLButtonElement>('[data-quota-interval-tab="5h"]')!
    await act(async () => tab5h.click())
    expect(doc.querySelector('[data-quota-history-chart="true"]')?.getAttribute('data-quota-interval')).toBe('5h')
    expect(doc.querySelector('[data-quota-trend-series="gemini-5h"]')).not.toBeNull()
    expect(doc.querySelector('[data-quota-trend-series="3p-5h"]')).not.toBeNull()

    await act(async () => root.unmount())
  })

  it('keeps single-series 30d chart crisp without tab bar', async () => {
    const dom = setupDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    await act(async () => {
      root.render(
        <QuotaHistoryChart
          points={[
            {
              fetchedAt: '2026-12-01T00:00:00Z',
              windows: [{
                id: 'monthly-30d',
                label: '30d',
                usedPercent: 15,
                windowSeconds: 2_592_000,
                resetAt: '2026-12-31T00:00:00Z',
              }],
            },
            {
              fetchedAt: '2026-12-15T00:00:00Z',
              windows: [{
                id: 'monthly-30d',
                label: '30d',
                usedPercent: 45,
                windowSeconds: 2_592_000,
                resetAt: '2026-12-31T00:00:00Z',
              }],
            },
          ]}
          activeWindows={[{
            id: 'monthly-30d',
            label: '30d',
            usedPercent: 45,
            remainingPercent: 55,
            windowSeconds: 2_592_000,
            resetAt: '2026-12-31T00:00:00Z',
          }]}
          zh={false}
          locale="en-US"
        />,
      )
    })

    const doc = dom.window.document
    expect(doc.querySelectorAll('[data-quota-interval-tab]').length).toBe(0)
    expect(doc.querySelector('[data-quota-history-chart="true"]')?.getAttribute('data-quota-series-count')).toBe('1')
    expect(doc.querySelector('[data-quota-cycle-bars="true"]')).not.toBeNull()
    expect(doc.querySelector('[data-quota-cycle-scroll="true"]')).not.toBeNull()
    expect(doc.querySelector('[data-quota-trend-scroll="true"]')).not.toBeNull()
    expect(doc.querySelector('[data-quota-forecast-line="true"]')).not.toBeNull()

    await act(async () => root.unmount())
  })
})

describe('RuntimeSubscriptionDetailPage compact rows & responsive layout', () => {
  it('collapses idle AGY windows, marks multi-window grid, and omits duplicate remaining text in legend', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T08:00:00Z'))
    const fixture = reactManagerFixture()
    try {
      const fetchSpy = vi.fn(async (url: string) => {
        if (url.includes('/api/quotas/history')) {
          return new Response(JSON.stringify({ entryId: 'runtime:agy:default', points: agyHistoryPoints }), {
            status: 200,
          })
        }
        return new Response(JSON.stringify({ profiles: [] }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      const agyProfile: RuntimeProfileSummary = {
        runtime: 'agy',
        id: 'default',
        displayName: 'AGY',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'authenticated',
        accountLabel: 'agy@example.com',
        quota: {
          id: 'runtime:agy:default',
          kind: 'runtime-subscription',
          runtime: 'agy',
          profileId: 'default',
          displayName: 'AGY',
          status: 'ok',
          windows: [...agyActiveWindows],
          fetchedAt: '2026-12-22T08:00:00Z',
          source: 'live-api',
        },
      }

      await fixture.render(
        <RuntimeSubscriptionDetailPage
          profile={agyProfile}
          locale="zh-CN"
          onBack={vi.fn()}
          onDeleted={vi.fn()}
          onMutated={vi.fn()}
        />,
      )

      await vi.waitFor(() => expect(fixture.document.querySelector('[data-quota-history-chart="true"]')).not.toBeNull())

      const grid = fixture.document.querySelector('.cxq-windows-grid')!
      expect(grid.getAttribute('data-windows-layout')).toBe('multi')
      expect(grid.getAttribute('data-window-count')).toBe('4')

      const geminiCard = fixture.document.querySelector('[data-detail-window-id="gemini-weekly"]')!
      expect(geminiCard.getAttribute('data-window-state')).toBe('active')
      expect(geminiCard.querySelector('.cxq-kpi-grid')).not.toBeNull()
      expect(geminiCard.querySelector('[data-window-idle="true"]')).toBeNull()
      expect(geminiCard.querySelector('.cxq-pace-legend')?.textContent).not.toContain('剩余 72%')

      const idleWeekly = fixture.document.querySelector('[data-detail-window-id="3p-weekly"]')!
      expect(idleWeekly.getAttribute('data-window-state')).toBe('idle')
      expect(idleWeekly.querySelector('.cxq-kpi-grid')).toBeNull()
      expect(idleWeekly.querySelector('[data-window-idle="true"]')?.textContent).toBe('尚无消耗记录')

      const idle5h = fixture.document.querySelector('[data-detail-window-id="3p-5h"]')!
      expect(idle5h.getAttribute('data-window-state')).toBe('idle')
      expect(idle5h.querySelector('.cxq-kpi-grid')).toBeNull()
      expect(idle5h.querySelector('[data-window-idle="true"]')?.textContent).toBe('尚无消耗记录')

      // Combined tabs inside detail page show only 7d and 5h
      const tabs = [...fixture.document.querySelectorAll('[data-quota-interval-tab]')]
      expect(tabs.map(t => t.textContent?.trim())).toEqual(['7d', '5h'])

      // Model groups line is removed from capacity section
      expect(fixture.document.body.textContent).not.toContain('模型分组')
      expect(fixture.document.querySelector('[data-detail-section="capacity"]')).toBeNull()
    } finally {
      await fixture.dispose()
    }
  })

  it('shows English idle copy and pairs single-window Codex sections side-by-side while keeping history full-width', async () => {
    const fixture = reactManagerFixture()
    try {
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ points: [] }), { status: 200 }))
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      const codexProfile: RuntimeProfileSummary = {
        runtime: 'codex',
        id: 'default',
        displayName: 'Default',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'authenticated',
        accountLabel: 'codex@example.com',
        quota: {
          id: 'runtime:codex:default',
          kind: 'runtime-subscription',
          runtime: 'codex',
          profileId: 'default',
          displayName: 'Codex',
          status: 'ok',
          windows: [{
            id: 'primary-7d',
            label: '7d',
            usedPercent: 0,
            remainingPercent: 100,
            windowSeconds: 604_800,
          }],
          balance: { amount: 250, currency: 'USD', label: 'Credits' },
          fetchedAt: '2026-12-22T08:00:00Z',
          source: 'live-api',
        },
      }

      await fixture.render(
        <RuntimeSubscriptionDetailPage
          profile={codexProfile}
          groupedProfiles={[codexProfile]}
          locale="en-US"
          onBack={vi.fn()}
          onDeleted={vi.fn()}
          onMutated={vi.fn()}
        />,
      )

      const paired = fixture.document.querySelector('[data-detail-layout="paired"]')!
      expect(paired.querySelector('[data-detail-section="windows"]')).not.toBeNull()
      expect(paired.querySelector('[data-detail-section="capacity"]')).not.toBeNull()

      const historySection = fixture.document.querySelector('[data-detail-section="history"]')!
      expect(paired.contains(historySection)).toBe(false)

      const idleNote = fixture.document.querySelector('[data-window-idle="true"]')
      expect(idleNote?.textContent).toBe('No usage yet')
    } finally {
      await fixture.dispose()
    }
  })

  it('defines @container cxq-detail-page responsive rules without !important', () => {
    const cssPath = path.resolve(
      process.cwd(),
      'packages/cli/src/renderer/manager/manager-quota-detail.css',
    )
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toContain('container-type: inline-size;')
    expect(css).toContain('container-name: cxq-detail-page;')
    expect(css).toContain('@container cxq-detail-page (min-width: 720px)')
    expect(css).not.toContain('!important')
    expect(css.split('\n').length).toBeLessThan(1000)
  })

  it('auto-revalidates stale quota on mount, focus, syncs parent updates, and exposes retry only on error', async () => {
    const fixture = reactManagerFixture()
    try {
      const staleProfile: RuntimeProfileSummary = {
        runtime: 'codex',
        id: 'default',
        displayName: 'Default',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'authenticated',
        accountLabel: 'dev@example.com',
        planLabel: 'promax',
        quota: {
          id: 'runtime:codex:default',
          kind: 'runtime-subscription',
          runtime: 'codex',
          profileId: 'default',
          displayName: 'Codex (Default)',
          accountLabel: 'dev@example.com',
          planLabel: 'promax',
          status: 'ok',
          fetchedAt: '2026-12-31T13:27:59.000Z',
          source: 'live-api',
          windows: [{
            id: 'primary-7d',
            label: '7d',
            usedPercent: 43,
            remainingPercent: 57,
            windowSeconds: 604_800,
          }],
        },
      }
      const freshProfile: RuntimeProfileSummary = {
        ...staleProfile,
        quota: {
          ...staleProfile.quota!,
          fetchedAt: new Date().toISOString(),
          windows: [{
            id: 'primary-7d',
            label: '7d',
            usedPercent: 0,
            remainingPercent: 100,
            windowSeconds: 604_800,
          }],
        },
      }
      let mode: 'stale-then-fresh' | 'error' | 'recover' = 'stale-then-fresh'
      const fetchSpy = vi.fn(async (url: string) => {
        if (url.includes('/api/quotas/history')) {
          return new Response(JSON.stringify({ entryId: 'runtime:codex:default', points: [] }), { status: 200 })
        }
        if (mode === 'error') {
          return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
        }
        if (url === '/api/runtime-profiles') {
          return new Response(JSON.stringify({ profiles: [staleProfile], cached: true, stale: true }), { status: 200 })
        }
        if (url === '/api/runtime-profiles?runtime=codex&refresh=1') {
          return new Response(JSON.stringify({ profiles: [freshProfile], cached: false, stale: false }), {
            status: 200,
          })
        }
        return new Response(JSON.stringify({ profiles: [freshProfile] }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      await fixture.render(
        <RuntimeSubscriptionDetailPage
          profile={staleProfile}
          groupedProfiles={[staleProfile]}
          locale="zh-CN"
          showHeaderBar={false}
          onBack={vi.fn()}
          onDeleted={vi.fn()}
          onMutated={vi.fn()}
        />,
      )

      await vi.waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith('/api/runtime-profiles?runtime=codex&refresh=1', {
          credentials: 'same-origin',
        })
        expect(fixture.document.body.textContent).toContain('剩余 100%')
      })
      expect(fixture.document.querySelector('[data-quota-retry="true"]')).toBeNull()

      fetchSpy.mockClear()
      await act(async () => {
        fixture.dom.window.dispatchEvent(new fixture.dom.window.Event('focus'))
      })
      await vi.waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith('/api/runtime-profiles', { credentials: 'same-origin' })
        expect(fetchSpy).toHaveBeenCalledWith('/api/runtime-profiles?runtime=codex&refresh=1', {
          credentials: 'same-origin',
        })
      })

      mode = 'error'
      await act(async () => {
        fixture.dom.window.dispatchEvent(new fixture.dom.window.Event('focus'))
      })
      await vi.waitFor(() => {
        expect(fixture.document.querySelector('[data-quota-refresh-error="true"]')).not.toBeNull()
        expect(fixture.document.querySelector('[data-quota-retry="true"]')).not.toBeNull()
      })
      mode = 'recover'
      fetchSpy.mockClear()
      await act(async () => {
        fixture.document.querySelector<HTMLButtonElement>('[data-quota-retry="true"]')!.click()
      })
      await vi.waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith('/api/runtime-profiles?runtime=codex&refresh=1', {
          credentials: 'same-origin',
        })
        expect(fixture.document.querySelector('[data-quota-refresh-error="true"]')).toBeNull()
      })

      const newerProfile: RuntimeProfileSummary = {
        ...freshProfile,
        quota: {
          ...freshProfile.quota!,
          fetchedAt: new Date(Date.now() + 60_000).toISOString(),
          windows: [{
            id: 'primary-7d',
            label: '7d',
            usedPercent: 12,
            remainingPercent: 88,
            windowSeconds: 604_800,
          }],
        },
      }
      await fixture.render(
        <RuntimeSubscriptionDetailPage
          profile={newerProfile}
          groupedProfiles={[newerProfile]}
          locale="zh-CN"
          showHeaderBar={false}
          onBack={vi.fn()}
          onDeleted={vi.fn()}
          onMutated={vi.fn()}
        />,
      )
      await vi.waitFor(() => {
        expect(fixture.document.body.textContent).toContain('剩余 88%')
      })
    } finally {
      await fixture.dispose()
    }
  })
})

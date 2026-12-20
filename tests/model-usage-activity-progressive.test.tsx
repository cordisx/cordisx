import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { ModelUsagePage } from '../packages/cli/src/renderer/manager/pages/ModelUsagePage.js'
import {
  addUtcDays,
  buildActivityCalendarModel,
  computeActivityMetrics,
  computeIntensityLevel,
  computeIntensityScaleRef,
  formatLocalDateKey,
} from '../packages/cli/src/renderer/manager/pages/model-usage/activity-calendar.js'
import {
  groupModelsByCanonicalName,
  parseModelReasoningEffort,
} from '../packages/cli/src/renderer/manager/pages/model-usage/formatters.js'
import { runProgressiveUsageOverview } from '../packages/cli/src/renderer/manager/pages/model-usage/progressive-loader.js'
import type {
  UsageOverviewDayBucket,
  UsageOverviewModelRow,
  UsageOverviewQuery,
  UsageOverviewResponse,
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
    settingsNavigationItems: [],
  } as unknown as ManagerSnapshot
}

function currentLocalDateKey(nowMs = Date.now()): string {
  return formatLocalDateKey(nowMs, new Date(nowMs).getTimezoneOffset())
}

function relativeDay(offsetDays: number, nowMs = Date.now()): string {
  return addUtcDays(currentLocalDateKey(nowMs), offsetDays)
}

function dayBucket(date: string, totalTokens: number, turns = 10, sessions = 2): UsageOverviewDayBucket {
  const inputTokens = Math.round(totalTokens * 0.8)
  const cachedInputTokens = Math.round(inputTokens * 0.5)
  const outputTokens = totalTokens - inputTokens
  return {
    date,
    totalTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    turns,
    sessions,
    officialCost: totalTokens > 0
      ? {
        amount: Number((totalTokens / 1_000_000 * 3).toFixed(2)),
        currency: 'USD',
        coverage: 'full',
        pricedTokens: totalTokens,
        unpricedTokens: 0,
      }
      : null,
    platformCost: null,
  }
}

function modelRow(
  model: string,
  totalTokens: number,
  providerIds: readonly string[] = ['agy-local'],
): UsageOverviewModelRow {
  const inputTokens = Math.round(totalTokens * 0.8)
  const outputTokens = totalTokens - inputTokens
  return {
    model,
    canonicalModel: model,
    providerIds,
    totalTokens,
    inputTokens,
    cachedInputTokens: Math.round(inputTokens * 0.5),
    outputTokens,
    reasoningTokens: Math.round(outputTokens * 0.3),
    cacheHitRate: 0.5,
    turns: 12,
    sessions: 2,
    share: 0.25,
    officialCost: { amount: 4.5, currency: 'USD', coverage: 'full', pricedTokens: totalTokens, unpricedTokens: 0 },
    platformCost: null,
  }
}

function makeNodeResponse(input: {
  readonly range: UsageOverviewResponse['range']
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly totalTokens: number
  readonly byDay: readonly UsageOverviewDayBucket[]
  readonly nodes: NonNullable<UsageOverviewResponse['availableFilters']['nodes']>
  readonly runtimes?: UsageOverviewResponse['availableFilters']['runtimes']
  readonly byModel?: readonly UsageOverviewModelRow[]
  readonly status?: 'ok' | 'unsupported' | 'offline' | 'error'
}): UsageOverviewResponse {
  const status = input.status ?? 'ok'
  const nowMs = Date.now()
  const inputTokens = Math.round(input.totalTokens * 0.8)
  const outputTokens = input.totalTokens - inputTokens
  return {
    range: input.range,
    generatedAt: new Date(nowMs).toISOString(),
    coverage: {
      observedSources: status === 'ok' ? 4 : 0,
      scannedFiles: status === 'ok' ? 4 : 0,
      skippedSources: 0,
      partial: status !== 'ok',
      runtimes: ['codex', 'claude-code'],
    },
    summary: {
      totalTokens: status === 'ok' ? input.totalTokens : 0,
      inputTokens: status === 'ok' ? inputTokens : 0,
      cachedInputTokens: status === 'ok' ? Math.round(inputTokens * 0.5) : 0,
      outputTokens: status === 'ok' ? outputTokens : 0,
      reasoningTokens: 0,
      cacheHitRate: status === 'ok' ? 0.5 : 0,
      sessionCount: status === 'ok' ? 3 : 0,
      turnCount: status === 'ok' ? 20 : 0,
      toolCallCount: status === 'ok' ? 10 : 0,
      avgTokensPerTurn: status === 'ok' ? Math.round(input.totalTokens / 20) : 0,
      officialCost: status === 'ok'
        ? { amount: 12, currency: 'USD', coverage: 'full', pricedTokens: input.totalTokens, unpricedTokens: 0 }
        : null,
      platformCost: null,
    },
    byDay: status === 'ok' ? input.byDay : [],
    byModel: status === 'ok' ? (input.byModel ?? [modelRow('gpt-5.4', input.totalTokens, ['openai'])]) : [],
    byProvider: status === 'ok'
      ? [
        {
          providerId: input.isSelf ? 'openai' : 'claude-code-local',
          label: input.isSelf ? 'Codex (OpenAI)' : 'Claude Code',
          runtime: input.isSelf ? 'codex' : 'claude-code',
          totalTokens: input.totalTokens,
          inputTokens,
          cachedInputTokens: Math.round(inputTokens * 0.5),
          outputTokens,
          reasoningTokens: 0,
          cacheHitRate: 0.5,
          turns: 20,
          sessions: 3,
          share: 1,
          officialCost: {
            amount: 12,
            currency: 'USD',
            coverage: 'full',
            pricedTokens: input.totalTokens,
            unpricedTokens: 0,
          },
          platformCost: null,
        },
      ]
      : [],
    byProject: [],
    topSessions: status === 'ok'
      ? [
        {
          sessionId: `sess-${input.nodeId}`,
          providerId: input.isSelf ? 'openai' : 'claude-code-local',
          providerLabel: input.isSelf ? 'Codex (OpenAI)' : 'Claude Code',
          runtime: input.isSelf ? 'codex' : 'claude-code',
          nodeId: input.nodeId,
          nodeDisplayName: input.displayName,
          title: `Session on ${input.displayName}`,
          model: 'gpt-5.4',
          canonicalModel: 'gpt-5.4',
          project: 'cordisx',
          cwd: '/workspace/cordisx',
          totalTokens: input.totalTokens,
          inputTokens,
          cachedInputTokens: Math.round(inputTokens * 0.5),
          outputTokens,
          reasoningTokens: 0,
          turns: 20,
          toolCalls: 10,
          updatedAt: new Date(nowMs - 1_800_000).toISOString(),
          officialCost: {
            amount: 12,
            currency: 'USD',
            coverage: 'full',
            pricedTokens: input.totalTokens,
            unpricedTokens: 0,
          },
          platformCost: null,
        },
      ]
      : [],
    availableFilters: {
      providers: [
        { id: input.isSelf ? 'openai' : 'claude-code-local', label: input.isSelf ? 'Codex (OpenAI)' : 'Claude Code' },
      ],
      models: ['gpt-5.4'],
      runtimes: input.runtimes ?? [
        { id: 'codex', label: 'Codex' },
        { id: 'claude-code', label: 'Claude Code' },
      ],
      nodes: input.nodes,
    },
    nodeStatuses: [
      {
        nodeId: input.nodeId,
        displayName: input.displayName,
        isSelf: input.isSelf,
        status,
        ...(status !== 'ok' ? { reason: 'TEST_FAILURE' } : {}),
      },
    ],
    partial: status !== 'ok',
  }
}

describe('Activity calendar grid builder & streak/peak metrics', () => {
  it('builds exact 365-day Sunday-aligned grid, month labels, p95 intensity buckets, weekly buckets, and cumulative curve', () => {
    const byDay = [
      dayBucket('2026-01-15', 100_000),
      dayBucket('2026-03-10', 300_000),
      dayBucket('2026-06-20', 600_000),
      dayBucket('2026-09-01', 900_000),
      dayBucket('2026-12-14', 1_000_000),
      dayBucket('2026-12-15', 1_200_000),
      dayBucket('2026-12-16', 1_500_000),
      dayBucket('2026-12-17', 2_000_000),
      dayBucket('2026-12-18', 10_000_000), // outlier spike
    ]
    const cal = buildActivityCalendarModel({
      byDay,
      range: '7d',
      locale: 'zh-CN',
      endDate: '2026-12-18',
    })

    // Exact 365-day window ending on 2026-12-18
    expect(cal.startDate).toBe('2025-12-19')
    expect(cal.endDate).toBe('2026-12-18')
    expect(cal.days).toHaveLength(365)
    expect(cal.weekCount).toBeGreaterThanOrEqual(52)
    expect(cal.weekCount).toBeLessThanOrEqual(53)
    expect(cal.weeks.every(col => col.length === 7)).toBe(true)

    // Bottom month labels in zh-CN cover the year without colliding
    expect(cal.monthLabels.length).toBeGreaterThanOrEqual(11)
    expect(cal.monthLabels.some(m => m.label === '1月')).toBe(true)
    expect(cal.monthLabels.some(m => m.label === '12月')).toBe(true)
    for (let i = 1; i < cal.monthLabels.length; i += 1) {
      expect(cal.monthLabels[i]!.weekIndex - cal.monthLabels[i - 1]!.weekIndex).toBeGreaterThanOrEqual(3)
    }

    // Selected 7d range window highlights 2026-12-12..2026-12-18 inclusive
    const inRangeDays = cal.days.filter(d => d.inSelectedRange)
    expect(inRangeDays).toHaveLength(7)
    expect(inRangeDays[0]!.date).toBe('2026-12-12')
    expect(inRangeDays.at(-1)!.date).toBe('2026-12-18')

    // Intensity buckets resist single extreme outlier so normal days still spread across levels 1..4
    const scaleRef = computeIntensityScaleRef(byDay.map(d => d.totalTokens))
    expect(scaleRef).toBe(2_000_000)
    expect(computeIntensityLevel(0, scaleRef)).toBe(0)
    expect(computeIntensityLevel(100_000, scaleRef)).toBe(1)
    expect(computeIntensityLevel(600_000, scaleRef)).toBe(2)
    expect(computeIntensityLevel(1_200_000, scaleRef)).toBe(3)
    expect(computeIntensityLevel(2_000_000, scaleRef)).toBe(4)

    // Weekly buckets preserve total sum across the 365-day window
    const expectedTotal = byDay.reduce((sum, d) => sum + d.totalTokens, 0)
    const weeklySum = cal.weeklyBuckets.reduce((sum, w) => sum + w.totalTokens, 0)
    expect(weeklySum).toBe(expectedTotal)
    expect(cal.weeklyBuckets.length).toBe(cal.weekCount)

    // Cumulative curve is monotonically non-decreasing and ends at exact window total
    expect(cal.cumulativePoints).toHaveLength(365)
    for (let i = 1; i < cal.cumulativePoints.length; i += 1) {
      expect(cal.cumulativePoints[i]!.cumulativeTokens).toBeGreaterThanOrEqual(
        cal.cumulativePoints[i - 1]!.cumulativeTokens,
      )
    }
    expect(cal.cumulativePoints.at(-1)!.cumulativeTokens).toBe(expectedTotal)

    // Metrics: 5-day streak ending today, peak day 2026-12-18
    expect(cal.metrics).toEqual({
      windowTotalTokens: expectedTotal,
      activeDays: 9,
      longestStreak: 5,
      currentStreak: 5,
      peakDay: { date: '2026-12-18', totalTokens: 10_000_000 },
    })

    // English locale month labels
    const enCal = buildActivityCalendarModel({ byDay, range: 'all', locale: 'en-US', endDate: '2026-12-18' })
    expect(enCal.monthLabels.some(m => m.label === 'Jan')).toBe(true)
    expect(enCal.monthLabels.some(m => m.label === 'Dec')).toBe(true)
    expect(enCal.days.every(d => d.inSelectedRange)).toBe(true)
  })

  it('computes currentStreak with yesterday grace period and resets to 0 after a gap', () => {
    const yesterdayGrace = computeActivityMetrics({
      byDay: [
        dayBucket('2026-12-10', 100),
        dayBucket('2026-12-11', 200),
        dayBucket('2026-12-12', 300),
        dayBucket('2026-12-13', 400),
        // gap on Dec 14
        dayBucket('2026-12-15', 500),
        dayBucket('2026-12-16', 500),
        dayBucket('2026-12-17', 500), // yesterday active, today (Dec 18) inactive
      ],
      startDate: '2025-12-19',
      endDate: '2026-12-18',
    })
    expect(yesterdayGrace.longestStreak).toBe(4)
    expect(yesterdayGrace.currentStreak).toBe(3)
    expect(yesterdayGrace.peakDay).toEqual({ date: '2026-12-17', totalTokens: 500 })

    const broken = computeActivityMetrics({
      byDay: [dayBucket('2026-12-15', 500), dayBucket('2026-12-16', 600)],
      startDate: '2025-12-19',
      endDate: '2026-12-18',
    })
    expect(broken.longestStreak).toBe(2)
    expect(broken.currentStreak).toBe(0)
  })
})

describe('Reasoning-effort model grouping', () => {
  it('groups reasoning-effort variants under their base model while protecting standalone tier names like qwen-max', () => {
    const rows: UsageOverviewModelRow[] = [
      modelRow('gemini-4-neon-high', 3_000_000),
      modelRow('gemini-4-neon-medium', 1_500_000),
      modelRow('gemini-4-neon-low', 500_000),
      modelRow('claude-sonnet-5-5', 2_000_000, ['claude-code-local']),
      modelRow('claude-sonnet-5-5-low', 800_000, ['claude-code-local']),
      modelRow('qwen-max', 900_000, ['dashscope']),
    ]

    const grouped = groupModelsByCanonicalName(rows)
    expect(grouped.map(g => g.canonicalModel)).toEqual([
      'gemini-4-neon',
      'claude-sonnet-5-5',
      'qwen-max',
    ])

    const neon = grouped[0]!
    expect(neon.totalTokens).toBe(5_000_000)
    expect(neon.efforts).toEqual(['high', 'medium', 'low'])
    expect(neon.hasDefaultEffort).toBe(false)
    expect(neon.children).toHaveLength(3)

    const sonnet = grouped[1]!
    expect(sonnet.totalTokens).toBe(2_800_000)
    expect(sonnet.efforts).toEqual(['low'])
    expect(sonnet.hasDefaultEffort).toBe(true)
    expect(sonnet.children).toHaveLength(2)

    const qwen = grouped[2]!
    expect(qwen.canonicalModel).toBe('qwen-max')
    expect(qwen.efforts).toEqual([])
    expect(parseModelReasoningEffort('qwen-max', new Set(['qwen-max']))).toEqual({ baseModel: 'qwen-max' })
  })
})

describe('Progressive per-node loading, heatmap modes, effort UI, and runtime filtering', () => {
  it('paints local node immediately, incrementally merges remote peers without double-counting, tolerates partial failure, and hydrates 365d calendar in background', async () => {
    const anchorNowMs = Date.now()
    const today = relativeDay(0, anchorNowMs)
    const dayMinus1 = relativeDay(-1, anchorNowMs)
    const dayMinus2 = relativeDay(-2, anchorNowMs)
    const dayMinus3 = relativeDay(-3, anchorNowMs)
    const peakDate = relativeDay(-120, anchorNowMs)

    const nodes = [
      { nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, online: true },
      { nodeId: 'node-gpu', displayName: 'GPU Server', isSelf: false, online: true },
      { nodeId: 'node-bad', displayName: 'Flaky Box', isSelf: false, online: true },
      { nodeId: 'node-off', displayName: 'Sleep Laptop', isSelf: false, online: false },
    ]

    let resolveMac7d!: (res: UsageOverviewResponse) => void
    let resolveGpu7d!: (res: UsageOverviewResponse) => void
    let rejectBad7d!: (err: Error) => void
    let resolveMacAll!: (res: UsageOverviewResponse) => void
    let resolveGpuAll!: (res: UsageOverviewResponse) => void
    let resolveBadAll!: (res: UsageOverviewResponse) => void

    const calls: UsageOverviewQuery[] = []
    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      calls.push(query)
      const target = query.nodeIds?.[0]
      if (query.range === '7d' && target === 'self') {
        return await new Promise<UsageOverviewResponse>(r => {
          resolveMac7d = r
        })
      }
      if (query.range === '7d' && target === 'node-gpu') {
        return await new Promise<UsageOverviewResponse>(r => {
          resolveGpu7d = r
        })
      }
      if (query.range === '7d' && target === 'node-bad') {
        return await new Promise<UsageOverviewResponse>((_r, reject) => {
          rejectBad7d = reject
        })
      }
      if (query.range === 'all' && target === 'self') {
        return await new Promise<UsageOverviewResponse>(r => {
          resolveMacAll = r
        })
      }
      if (query.range === 'all' && target === 'node-gpu') {
        return await new Promise<UsageOverviewResponse>(r => {
          resolveGpuAll = r
        })
      }
      if (query.range === 'all' && target === 'node-bad') {
        return await new Promise<UsageOverviewResponse>(r => {
          resolveBadAll = r
        })
      }
      return makeNodeResponse({
        range: query.range,
        nodeId: 'node-mac',
        displayName: 'MacBook Pro',
        isSelf: true,
        totalTokens: 1_000_000,
        byDay: [dayBucket(today, 1_000_000)],
        nodes,
      })
    })

    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(
          <ModelUsagePage
            snapshot={makeSnapshot('zh-CN')}
            loadOverview={loadOverview}
            progressive
          />,
        )
      })

      // Immediate shell & skeleton rendered on cold start (no blank spinner wall)
      expect(container.querySelector('[data-usage-skeleton="true"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-activity-skeleton="true"]')).not.toBeNull()
      expect(container.querySelector('[data-usage-loading="true"]')?.textContent).toContain('正在统计消耗数据…')

      // Local node finishes FIRST -> immediate real paint while remotes are still in flight!
      await act(async () => {
        resolveMac7d(
          makeNodeResponse({
            range: '7d',
            nodeId: 'node-mac',
            displayName: 'MacBook Pro',
            isSelf: true,
            totalTokens: 2_000_000,
            byDay: [dayBucket(today, 2_000_000)],
            nodes,
          }),
        )
      })

      expect(container.querySelector('[data-usage-skeleton="true"]')).toBeNull()
      expect(container.querySelector('[data-usage-kpi="total"] .cxmu-kpi-value')?.textContent).toBe('2M')
      expect(container.querySelector('[data-usage-progress-pill="true"]')?.textContent).toContain('已汇总 1/3 台设备')
      expect(container.querySelector('[data-usage-calendar-hydrating="true"]')).not.toBeNull()

      // Remote peer 1 (GPU Server) finishes -> merges incrementally without double-counting!
      await act(async () => {
        resolveGpu7d(
          makeNodeResponse({
            range: '7d',
            nodeId: 'node-gpu',
            displayName: 'GPU Server',
            isSelf: false,
            totalTokens: 3_000_000,
            byDay: [dayBucket(dayMinus1, 1_000_000), dayBucket(today, 2_000_000)],
            nodes,
          }),
        )
      })
      expect(container.querySelector('[data-usage-kpi="total"] .cxmu-kpi-value')?.textContent).toBe('5M')
      expect(container.querySelector('[data-usage-progress-pill="true"]')?.textContent).toContain('已汇总 2/3 台设备')

      // Remote peer 2 (Flaky Box) fails -> graceful partial failure, progress pill vanishes, data preserved!
      await act(async () => {
        rejectBad7d(new Error('ETIMEDOUT'))
      })
      expect(container.querySelector('[data-usage-kpi="total"] .cxmu-kpi-value')?.textContent).toBe('5M')
      expect(container.querySelector('[data-usage-progress-pill="true"]')).toBeNull()
      const notice = container.querySelector('[data-usage-partial-nodes-notice="true"]')
      expect(notice?.textContent).toContain('Flaky Box')
      expect(notice?.textContent).toContain('Sleep Laptop')

      // Background 365-day calendar finishes hydrating -> updates full-year streaks & peak day!
      await act(async () => {
        resolveMacAll(
          makeNodeResponse({
            range: 'all',
            nodeId: 'node-mac',
            displayName: 'MacBook Pro',
            isSelf: true,
            totalTokens: 12_000_000,
            byDay: [
              dayBucket(peakDate, 6_000_000),
              dayBucket(dayMinus2, 1_000_000),
              dayBucket(dayMinus1, 2_000_000),
              dayBucket(today, 3_000_000),
            ],
            nodes,
          }),
        )
        resolveGpuAll(
          makeNodeResponse({
            range: 'all',
            nodeId: 'node-gpu',
            displayName: 'GPU Server',
            isSelf: false,
            totalTokens: 4_000_000,
            byDay: [dayBucket(dayMinus3, 2_000_000), dayBucket(today, 2_000_000)],
            nodes,
          }),
        )
        resolveBadAll(
          makeNodeResponse({
            range: 'all',
            nodeId: 'node-bad',
            displayName: 'Flaky Box',
            isSelf: false,
            totalTokens: 0,
            byDay: [],
            nodes,
            status: 'error',
          }),
        )
      })

      expect(container.querySelector('[data-usage-calendar-hydrating="true"]')).toBeNull()
      // 4-day consecutive streak: dayMinus3..today
      expect(container.querySelector('[data-usage-kpi-longest-streak="true"]')?.textContent).toContain('4')
      expect(container.querySelector('[data-usage-kpi-current-streak="true"]')?.textContent).toContain('4')
      // Peak day from 365d calendar: peakDate with 6M (even though active range is 7d!)
      expect(container.querySelector('[data-usage-kpi-peak="true"]')?.textContent).toContain('6M')

      // Switch heatmap view modes: daily -> weekly -> cumulative
      expect(container.querySelector('[data-usage-heatmap-view="daily"]')).not.toBeNull()
      const dayCell = container.querySelector(`[data-usage-heatmap-day="${peakDate}"]`)
      expect(dayCell).not.toBeNull()
      await act(async () => {
        dayCell!.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
        dayCell!.dispatchEvent(new dom.window.FocusEvent('focus', { bubbles: true }))
      })
      expect(container.querySelector('[data-usage-activity-tooltip="true"]')?.textContent).toContain(peakDate)

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-activity-mode="weekly"]')?.click()
      })
      expect(container.querySelector('[data-usage-heatmap-view="weekly"]')).not.toBeNull()

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-activity-mode="cumulative"]')?.click()
      })
      expect(container.querySelector('[data-usage-heatmap-view="cumulative"]')).not.toBeNull()

      // Switching range 7d -> 30d hits cached 365d calendar without re-fetching range=all!
      const allCallsBefore = calls.filter(c => c.range === 'all').length
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-usage-range="30d"]')?.click()
      })
      const allCallsAfter = calls.filter(c => c.range === 'all').length
      expect(allCallsAfter).toBe(allCallsBefore)
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('renders grouped reasoning-effort sub-rows, sleek filter pills, and multi-select Runtime filter', async () => {
    const overview = makeNodeResponse({
      range: '7d',
      nodeId: 'node-mac',
      displayName: 'MacBook Pro',
      isSelf: true,
      totalTokens: 5_000_000,
      byDay: [dayBucket(relativeDay(0), 5_000_000)],
      nodes: [{ nodeId: 'node-mac', displayName: 'MacBook Pro', isSelf: true, online: true }],
      runtimes: [
        { id: 'codex', label: 'Codex' },
        { id: 'claude-code', label: 'Claude Code' },
        { id: 'agy', label: 'Antigravity' },
      ],
      byModel: [
        modelRow('gemini-4-neon-high', 2_500_000, ['agy-local']),
        modelRow('gemini-4-neon-medium', 1_500_000, ['agy-local']),
        modelRow('gemini-4-neon-low', 1_000_000, ['agy-local']),
      ],
    })

    const calls: UsageOverviewQuery[] = []
    const loadOverview = vi.fn(async (query: UsageOverviewQuery) => {
      calls.push(query)
      return overview
    })

    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(<ModelUsagePage snapshot={makeSnapshot('zh-CN')} loadOverview={loadOverview} />)
      })

      // Runtime multi-select filter appears alongside provider/model filters
      expect(container.querySelector('[data-usage-runtime-filter="true"] .t-select')).not.toBeNull()

      // Effort variants roll up under single expandable gemini-4-neon parent row
      const parentRow = container.querySelector<HTMLTableRowElement>('[data-usage-merged-model-row="gemini-4-neon"]')
      expect(parentRow).not.toBeNull()
      expect(parentRow?.textContent).toContain('3 档推理')
      expect(parentRow?.querySelector('[data-usage-model-effort-badge="high"]')).not.toBeNull()
      expect(parentRow?.querySelector('[data-usage-model-effort-badge="medium"]')).not.toBeNull()
      expect(parentRow?.querySelector('[data-usage-model-effort-badge="low"]')).not.toBeNull()
      expect(container.querySelectorAll('[data-usage-model-subrow]')).toHaveLength(0)

      // Expand parent row -> shows 3 effort breakdown sub-rows
      await act(async () => {
        parentRow!.click()
      })
      expect(container.querySelectorAll('[data-usage-model-subrow]')).toHaveLength(3)

      // Click high effort sub-row -> renders sleek filter pill with dismiss button and ghost clear button
      await act(async () => {
        container.querySelector<HTMLTableRowElement>('[data-usage-model-subrow="gemini-4-neon-high"]')?.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d', models: ['gemini-4-neon-high'] })
      const pill = container.querySelector('[data-usage-clear-model="gemini-4-neon-high"]')
      expect(pill?.classList.contains('cxmu-filter-pill')).toBe(true)
      expect(pill?.querySelector('.cxmu-filter-pill-prefix')?.textContent).toBe('模型')
      expect(pill?.querySelector('.cxmu-filter-pill-value')?.textContent).toBe('gemini-4-neon-high')
      const dismissBtn = pill?.querySelector<HTMLButtonElement>('.cxmu-filter-pill-dismiss')
      expect(dismissBtn).not.toBeNull()
      expect(container.querySelector('[data-usage-clear-all="true"] .cordisx-host-icon')).not.toBeNull()

      // Dismiss individual filter pill clears the filter cleanly
      await act(async () => {
        dismissBtn!.click()
      })
      expect(calls.at(-1)).toEqual({ range: '7d' })
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })

  it('runProgressiveUsageOverview completes in 1 call on single-device mode', async () => {
    const single = makeNodeResponse({
      range: '7d',
      nodeId: 'node-mac',
      displayName: 'MacBook Pro',
      isSelf: true,
      totalTokens: 1_000_000,
      byDay: [dayBucket(relativeDay(0), 1_000_000)],
      nodes: [],
    })
    const singleClean: UsageOverviewResponse = {
      ...single,
      availableFilters: { providers: single.availableFilters.providers, models: single.availableFilters.models },
    }
    const updates: number[] = []
    const loadNode = vi.fn(async () => singleClean)
    const result = await runProgressiveUsageOverview({
      query: { range: '7d' },
      loadNode,
      signal: new AbortController().signal,
      onUpdate: u => updates.push(u.completedNodes),
    })
    expect(loadNode).toHaveBeenCalledTimes(1)
    expect(updates).toEqual([1])
    expect(result.summary.totalTokens).toBe(1_000_000)
  })

  it('shows non-blocking background indexing pill, auto-revalidates until complete, and renders SQLite fallback footnote', async () => {
    vi.useFakeTimers()
    const dom = attachDom('zh-CN')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)

    const today = relativeDay(0)
    let pollCount = 0
    const makeRes = (indexing: boolean): UsageOverviewResponse => {
      const base = makeNodeResponse({
        range: 'all',
        nodeId: 'node-mac',
        displayName: 'MacBook Pro',
        isSelf: true,
        totalTokens: indexing ? 1_000_000 : 5_000_000,
        byDay: [dayBucket(today, indexing ? 1_000_000 : 5_000_000)],
        nodes: [],
      })
      return {
        ...base,
        coverage: {
          ...base.coverage,
          partial: indexing,
          indexingInProgress: indexing,
          sqliteFallbackSources: indexing ? 0 : 12,
        },
        availableFilters: {
          providers: base.availableFilters.providers,
          models: base.availableFilters.models,
          runtimes: base.availableFilters.runtimes,
        },
      }
    }

    const loadOverview = vi.fn(async () => {
      pollCount += 1
      return makeRes(pollCount === 1)
    })

    try {
      await act(async () => {
        root.render(
          React.createElement(ModelUsagePage, {
            snapshot: makeSnapshot('zh-CN'),
            loadOverview,
            progressive: false,
          }),
        )
      })
      await act(async () => {
        await Promise.resolve()
      })

      const pill = container.querySelector('[data-usage-indexing="true"]')
      expect(pill).not.toBeNull()
      expect(pill?.textContent).toContain('正在后台索引历史会话')

      // Advance 3s -> auto-revalidates and transitions to completed state with SQLite fallback footnote!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100)
      })

      expect(loadOverview.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(container.querySelector('[data-usage-indexing="true"]')).toBeNull()
      const footnote = container.querySelector('[data-usage-footnote="true"]')
      expect(footnote?.textContent).toContain('12')
      expect(footnote?.textContent).toContain('SQLite')
    } finally {
      vi.useRealTimers()
      await act(async () => {
        root.unmount()
      })
      dom.window.close()
    }
  })
})

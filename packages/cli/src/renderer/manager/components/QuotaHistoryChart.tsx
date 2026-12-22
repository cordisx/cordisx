import { useEffect, useMemo, useRef, useState } from 'react'
import type { QuotaBalance, QuotaHistoryPoint, QuotaWindow } from '../../../quota/types.js'
import { formatDurationShort, formatTimestampCompact } from './quota-format.js'
import {
  alignSeriesCycles,
  analyzeCostHistory,
  analyzeQuotaWindowCycles,
  groupHistorySeriesByInterval,
  type QuotaCyclePoint,
  type QuotaCycleSeriesAnalysis,
  type QuotaForecastSegment,
} from './quota-history-cycles.js'

const SERIES_COLORS = ['#16a34a', '#2563eb', '#d97706', '#7c3aed', '#0891b2'] as const

interface AnalyzedBucketSeries {
  readonly seriesId: string
  readonly seriesName: string
  readonly color: string
  readonly idx: number
  readonly analysis: QuotaCycleSeriesAnalysis
  readonly allPoints: readonly QuotaCyclePoint[]
}

function formatForecastSummary(
  forecast: QuotaForecastSegment | undefined,
  unitLabel: string,
  zh: boolean,
): string | undefined {
  if (!forecast) return undefined
  const rateStr = `${forecast.burnRatePerUnit.toFixed(1)}%/${unitLabel}`
  if (forecast.exhaustAtMs !== undefined) {
    const secs = Math.max(0, (forecast.exhaustAtMs - forecast.fromMs) / 1_000)
    return zh
      ? `按当前速率 ${rateStr} 预估，约 ${formatDurationShort(secs, true)}后耗尽`
      : `At ${rateStr}, projected to exhaust in ~${formatDurationShort(secs, false)}`
  }
  const rem = Math.round(forecast.projectedRemainingAtReset ?? forecast.toRemainingPercent)
  return zh
    ? `按当前速率 ${rateStr} 预估，重置时剩余 ${rem}%`
    : `At ${rateStr}, projected ${rem}% left at reset`
}

function findNearestPoint(
  points: readonly QuotaCyclePoint[],
  targetTs: number,
  toleranceMs: number,
): QuotaCyclePoint | undefined {
  let best: QuotaCyclePoint | undefined
  let bestDiff = Infinity
  for (const pt of points) {
    const diff = Math.abs(pt.ts - targetTs)
    if (diff < bestDiff) {
      bestDiff = diff
      best = pt
    }
  }
  return best && bestDiff <= toleranceMs ? best : undefined
}

function CostHistoryBars({
  points,
  activeWindow,
  balance,
  zh,
  locale,
}: {
  readonly points: readonly QuotaHistoryPoint[]
  readonly activeWindow?: QuotaWindow | undefined
  readonly balance?: QuotaBalance | undefined
  readonly zh: boolean
  readonly locale: string
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [hoveredIdx, setHoveredIdx] = useState<number | undefined>(undefined)
  const analysis = useMemo(
    () => analyzeCostHistory(points, activeWindow, balance),
    [points, activeWindow, balance],
  )

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [analysis?.days.length])

  if (!analysis) return null
  const colW = 40
  const chartW = Math.max(360, analysis.days.length * colW)
  const chartH = 148
  const padT = 18
  const padB = 26
  const plotH = chartH - padT - padB
  const barW = 22
  const hovered = hoveredIdx !== undefined ? analysis.days[hoveredIdx] : undefined

  return (
    <div className="cxq-history-wrap" data-quota-history-chart="cost">
      <div className="cxq-cycle-scroll" ref={scrollRef} data-quota-cost-scroll="true">
        <svg
          className="cxq-history-svg"
          style={{ width: `${chartW}px`, minWidth: '100%', height: `${chartH}px` }}
          viewBox={`0 0 ${chartW} ${chartH}`}
          role="img"
          aria-label={zh ? '每日消耗柱状图' : 'Daily spend bar chart'}
          onMouseLeave={() => setHoveredIdx(undefined)}
        >
          {[0, 0.5, 1].map(frac => {
            const y = padT + plotH - frac * plotH
            return (
              <line
                key={frac}
                x1={0}
                y1={y}
                x2={chartW}
                y2={y}
                stroke="var(--cx-border)"
                strokeDasharray={frac === 0.5 ? '3 3' : undefined}
                strokeWidth="1"
              />
            )
          })}
          {analysis.days.map((day, idx) => {
            const barH = (day.amount / analysis.maxCost) * plotH
            const x = (idx + 0.5) * (chartW / analysis.days.length) - barW / 2
            const nonZero = day.amount > 0
            const y = nonZero ? padT + plotH - Math.max(4, barH) : padT + plotH - 2
            return (
              <g key={day.fetchedAt} onMouseEnter={() => setHoveredIdx(idx)}>
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={nonZero ? Math.max(4, barH) : 2}
                  rx="3"
                  fill={hoveredIdx === idx ? '#15803d' : nonZero ? '#16a34a' : 'var(--cx-border)'}
                  fillOpacity={nonZero ? 0.88 : 0.6}
                >
                  <title>
                    {`${formatTimestampCompact(day.fetchedAt, locale) ?? day.label} · $${day.amount.toFixed(4)}`}
                  </title>
                </rect>
                {(analysis.days.length <= 14 || idx % 2 === 0 || idx === analysis.days.length - 1)
                  ? (
                    <text
                      x={x + barW / 2}
                      y={chartH - 8}
                      fill="var(--cx-muted)"
                      fontSize="10"
                      textAnchor="middle"
                    >
                      {day.label}
                    </text>
                  )
                  : null}
              </g>
            )
          })}
        </svg>
      </div>
      <div className="cxq-history-legend">
        <span className="cxq-history-legend-item">
          <span className="cxq-history-swatch" style={{ background: '#16a34a' }} aria-hidden="true" />
          <span>
            {zh
              ? `近 ${analysis.days.length} 天累计 $${analysis.totalCost.toFixed(4)} · 日均 $${
                analysis.avgDailyCost.toFixed(4)
              }`
              : `${analysis.days.length}d total $${analysis.totalCost.toFixed(4)} · avg $${
                analysis.avgDailyCost.toFixed(4)
              }/d`}
          </span>
        </span>
        {hovered
          ? (
            <span className="cxq-cycle-readout" data-quota-history-tooltip="true">
              {hovered.label} · ${hovered.amount.toFixed(4)}
            </span>
          )
          : analysis.projectedCycleSpend !== undefined && analysis.projectedRemainingUsd !== undefined
          ? (
            <span className="cxq-cycle-readout" data-quota-cost-forecast="true">
              {zh
                ? `按当前速率预估重置时已用 $${analysis.projectedCycleSpend.toFixed(2)} · 剩余 $${
                  analysis.projectedRemainingUsd.toFixed(2)
                }`
                : `Projected at reset: $${analysis.projectedCycleSpend.toFixed(2)} used · $${
                  analysis.projectedRemainingUsd.toFixed(2)
                } left`}
            </span>
          )
          : null}
      </div>
    </div>
  )
}

export function QuotaHistoryChart({
  points,
  activeWindows,
  balance,
  zh,
  locale,
}: {
  readonly points: readonly QuotaHistoryPoint[]
  readonly activeWindows?: readonly QuotaWindow[] | undefined
  readonly balance?: QuotaBalance | undefined
  readonly zh: boolean
  readonly locale: string
}) {
  const barScrollRef = useRef<HTMLDivElement>(null)
  const lineScrollRef = useRef<HTMLDivElement>(null)
  const [selectedCycleId, setSelectedCycleId] = useState<string | undefined>(undefined)
  const [hoveredTs, setHoveredTs] = useState<number | undefined>(undefined)

  const buckets = useMemo(
    () => groupHistorySeriesByInterval(points, activeWindows),
    [points, activeWindows],
  )

  const [selectedBucketKey, setSelectedBucketKey] = useState<string | undefined>(undefined)
  const activeBucket = useMemo(() => {
    if (selectedBucketKey) {
      const matched = buckets.find(b => b.key === selectedBucketKey)
      if (matched) return matched
    }
    return buckets[0]
  }, [buckets, selectedBucketKey])

  const bucketAnalyses = useMemo<readonly AnalyzedBucketSeries[]>(() => {
    if (!activeBucket) return []
    const result: AnalyzedBucketSeries[] = []
    activeBucket.series.forEach((desc, idx) => {
      const activeWin = activeWindows?.find(w => w.id === desc.id)
      const analysis = analyzeQuotaWindowCycles(points, desc.id, activeWin)
      if (!analysis || analysis.cycles.length === 0) return
      result.push({
        seriesId: desc.id,
        seriesName: desc.seriesName,
        color: SERIES_COLORS[idx % SERIES_COLORS.length]!,
        idx: result.length,
        analysis,
        allPoints: analysis.cycles.flatMap(c => c.points),
      })
    })
    return result
  }, [activeBucket, activeWindows, points])

  const alignedColumns = useMemo(() => {
    if (!activeBucket || bucketAnalyses.length <= 1) return []
    return alignSeriesCycles(
      bucketAnalyses.map(item => ({
        seriesId: item.seriesId,
        seriesName: item.seriesName,
        color: item.color,
        windowSeconds: item.analysis.windowSeconds,
        cycles: item.analysis.cycles,
      })),
      activeBucket.windowSeconds,
    )
  }, [activeBucket, bucketAnalyses])

  const allTimestamps = useMemo(() => {
    const seen = new Set<number>()
    for (const item of bucketAnalyses) {
      for (const pt of item.allPoints) seen.add(pt.ts)
    }
    return [...seen].sort((a, b) => a - b)
  }, [bucketAnalyses])

  useEffect(() => {
    setSelectedCycleId(undefined)
    setHoveredTs(undefined)
    if (barScrollRef.current) barScrollRef.current.scrollLeft = barScrollRef.current.scrollWidth
    if (lineScrollRef.current) lineScrollRef.current.scrollLeft = lineScrollRef.current.scrollWidth
  }, [activeBucket?.key, bucketAnalyses.length, alignedColumns.length])

  const hasCostOnly = buckets.length === 0
    && points.some(p => p.windows.length === 0 && typeof p.balanceAmount === 'number')
  if (hasCostOnly) {
    return (
      <CostHistoryBars
        points={points}
        activeWindow={activeWindows?.[0]}
        balance={balance}
        zh={zh}
        locale={locale}
      />
    )
  }

  if (!activeBucket || bucketAnalyses.length === 0) {
    return (
      <p className="cxr-quota-note" data-quota-history-empty="true">
        {zh
          ? '已开始记录基线采样（当前采样不足），后续刷新将自动绘制周期速率与趋势图。'
          : 'Baseline sampling started. Cycle burn-rate bars and trend chart will appear after subsequent refreshes.'}
      </p>
    )
  }

  const isMultiSeries = bucketAnalyses.length > 1
  const primary = bucketAnalyses[0]!
  const unitLabel = activeBucket.rateUnit === 'day' ? (zh ? '天' : 'd') : (zh ? '小时' : 'h')
  const bucketKeySafe = activeBucket.key.replace(/[^a-z0-9_-]/gi, '-')

  const domainMinMs = Math.min(...bucketAnalyses.map(s => s.analysis.domainMinMs))
  const domainMaxMs = Math.max(...bucketAnalyses.map(s => s.analysis.domainMaxMs))
  const maxCyclesCount = Math.max(1, ...bucketAnalyses.map(s => s.analysis.cycles.length))
  const separatorCycles = bucketAnalyses.reduce(
    (best, cur) => cur.analysis.cycles.length > best.length ? cur.analysis.cycles : best,
    primary.analysis.cycles,
  )

  const singleCycles = primary.analysis.cycles
  const columnCount = isMultiSeries ? alignedColumns.length : singleCycles.length
  const allRates = isMultiSeries
    ? alignedColumns.flatMap(col => col.entries.map(e => e.cycle.burnRate))
    : singleCycles.map(c => c.burnRate)
  const maxRate = Math.max(10, ...allRates)

  const barColWidth = isMultiSeries
    ? Math.max(activeBucket.rateUnit === 'day' ? 80 : 72, bucketAnalyses.length * 26 + 28)
    : activeBucket.rateUnit === 'day'
    ? 76
    : 64
  const barPlotWidth = Math.max(320, columnCount * barColWidth)
  const barSvgHeight = 128
  const barPadT = 18
  const barPadB = 24
  const barInnerH = barSvgHeight - barPadT - barPadB

  const selectedSingleCycle = singleCycles.find(c => c.id === selectedCycleId) ?? singleCycles.at(-1)!
  const selectedAlignedCol = alignedColumns.find(c => c.id === selectedCycleId) ?? alignedColumns.at(-1)

  const lineWidth = Math.max(520, maxCyclesCount * 140)
  const lineHeight = 168
  const padL = 38
  const padR = 18
  const padT = 14
  const padB = 24
  const plotW = lineWidth - padL - padR
  const plotH = lineHeight - padT - padB
  const spanT = Math.max(1, domainMaxMs - domainMinMs)
  const xOf = (ms: number) => padL + ((ms - domainMinMs) / spanT) * plotW
  const yOf = (remPct: number) => padT + plotH - (Math.max(0, Math.min(100, remPct)) / 100) * plotH
  const hoverToleranceMs = Math.max(60_000, spanT * 0.04)

  const hoveredMatches = hoveredTs !== undefined
    ? bucketAnalyses
      .map(s => ({ series: s, point: findNearestPoint(s.allPoints, hoveredTs, hoverToleranceMs) }))
      .filter((item): item is { series: AnalyzedBucketSeries; point: QuotaCyclePoint } => Boolean(item.point))
    : []

  const latestForecastToMs = bucketAnalyses.reduce(
    (maxMs, s) => s.analysis.forecast ? Math.max(maxMs, s.analysis.forecast.toMs) : maxMs,
    0,
  )
  const startLabel = allTimestamps[0] !== undefined
    ? formatTimestampCompact(new Date(allTimestamps[0]).toISOString(), locale) ?? ''
    : ''
  const endLabel = latestForecastToMs > 0
    ? formatTimestampCompact(new Date(latestForecastToMs).toISOString(), locale) ?? ''
    : allTimestamps.at(-1) !== undefined
    ? formatTimestampCompact(new Date(allTimestamps.at(-1)!).toISOString(), locale) ?? ''
    : ''

  const handleTrendMouseMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (allTimestamps.length === 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width) return
    const svgX = ((event.clientX - rect.left) / rect.width) * lineWidth
    const frac = Math.max(0, Math.min(1, (svgX - padL) / plotW))
    const targetMs = domainMinMs + frac * spanT
    let closest = allTimestamps[0]!
    let bestDiff = Math.abs(closest - targetMs)
    for (const ts of allTimestamps) {
      const diff = Math.abs(ts - targetMs)
      if (diff < bestDiff) {
        bestDiff = diff
        closest = ts
      }
    }
    setHoveredTs(closest)
  }

  return (
    <div
      className="cxq-history-wrap"
      data-quota-history-chart="true"
      data-quota-interval={activeBucket.key}
      data-quota-series-count={bucketAnalyses.length}
    >
      {buckets.length > 1
        ? (
          <div
            className="cxq-series-switcher"
            role="tablist"
            aria-label={zh ? '选择配额周期' : 'Select quota interval'}
          >
            {buckets.map(bucket => (
              <button
                key={bucket.key}
                type="button"
                role="tab"
                className="cxq-series-tab"
                aria-selected={bucket.key === activeBucket.key}
                data-quota-interval-tab={bucket.key}
                data-quota-series-tab={bucket.key}
                onClick={() => setSelectedBucketKey(bucket.key)}
              >
                {bucket.label}
              </button>
            ))}
          </div>
        )
        : null}

      <div className="cxq-cycle-panel" data-quota-cycle-bars="true">
        <div className="cxq-cycle-panel-head">
          <span className="cxq-cycle-subtitle">
            {zh ? `周期消耗速率 (${columnCount} 个周期)` : `Burn rate per cycle (${columnCount})`}
          </span>
          <span className="cxq-cycle-readout" data-quota-cycle-readout="true">
            {isMultiSeries && selectedAlignedCol
              ? `${selectedAlignedCol.isCurrent ? (zh ? '当前' : 'Now') : selectedAlignedCol.label} · ${
                selectedAlignedCol.entries
                  .map(e => `${e.seriesName} ${e.cycle.burnRate.toFixed(1)}%/${unitLabel}`)
                  .join(' · ')
              }`
              : `${selectedSingleCycle.label} · ${selectedSingleCycle.burnRate.toFixed(1)}%/${unitLabel} · ${
                zh
                  ? `峰值已用 ${Math.round(selectedSingleCycle.peakUsedPercent)}%`
                  : `peak ${Math.round(selectedSingleCycle.peakUsedPercent)}% used`
              }`}
          </span>
        </div>
        <div className="cxq-cycle-scroll" ref={barScrollRef} data-quota-cycle-scroll="true">
          <svg
            className="cxq-cycle-bar-svg"
            style={{ width: `${barPlotWidth}px`, minWidth: '100%', height: `${barSvgHeight}px` }}
            viewBox={`0 0 ${barPlotWidth} ${barSvgHeight}`}
            role="img"
            aria-label={zh ? '各周期消耗速率柱状图' : 'Per-cycle burn rate bar chart'}
          >
            {isMultiSeries
              ? alignedColumns.map((col, colIdx) => {
                const slotW = barPlotWidth / alignedColumns.length
                const groupCenter = (colIdx + 0.5) * slotW
                const seriesCount = bucketAnalyses.length
                const innerGap = 4
                const maxGroupW = Math.min(seriesCount * 24 + (seriesCount - 1) * innerGap, slotW * 0.72)
                const subBarW = Math.max(10, (maxGroupW - innerGap * (seriesCount - 1)) / seriesCount)
                const groupStart = groupCenter - (subBarW * seriesCount + innerGap * (seriesCount - 1)) / 2
                const selected = col.id === selectedAlignedCol?.id
                return (
                  <g
                    key={col.id}
                    className="cxq-cycle-bar-group"
                    data-cycle-id={col.id}
                    data-cycle-grouped="true"
                    onMouseEnter={() => setSelectedCycleId(col.id)}
                    onClick={() => setSelectedCycleId(col.id)}
                  >
                    {bucketAnalyses.map((series, sIdx) => {
                      const matched = col.entries.find(e => e.seriesId === series.seriesId)
                      if (!matched) return null
                      const { cycle } = matched
                      const nonZero = cycle.burnRate > 0
                      const barH = nonZero ? Math.max(4, (cycle.burnRate / maxRate) * barInnerH) : 3
                      const bx = groupStart + sIdx * (subBarW + innerGap)
                      const by = barPadT + barInnerH - barH
                      return (
                        <g key={series.seriesId} data-cycle-series-bar={series.seriesId}>
                          <rect
                            x={bx}
                            y={by}
                            width={subBarW}
                            height={barH}
                            rx="3"
                            fill={series.color}
                            fillOpacity={!nonZero ? 0.32 : selected ? 0.96 : col.isCurrent ? 0.85 : 0.65}
                          >
                            <title>
                              {`${series.seriesName} · ${col.label} · ${cycle.burnRate.toFixed(1)}%/${unitLabel} · ${
                                zh
                                  ? `峰值已用 ${Math.round(cycle.peakUsedPercent)}%`
                                  : `peak ${Math.round(cycle.peakUsedPercent)}% used`
                              }`}
                            </title>
                          </rect>
                          <text
                            x={bx + subBarW / 2}
                            y={Math.max(11, by - 4)}
                            fill={nonZero ? 'var(--cx-text)' : 'var(--cx-muted)'}
                            fontSize="9"
                            textAnchor="middle"
                          >
                            {cycle.burnRate.toFixed(nonZero ? 1 : 0)}%
                          </text>
                        </g>
                      )
                    })}
                    <text
                      x={groupCenter}
                      y={barSvgHeight - 7}
                      fill={selected ? 'var(--cx-text)' : 'var(--cx-muted)'}
                      fontSize="9.5"
                      textAnchor="middle"
                    >
                      {col.isCurrent ? (zh ? '当前' : 'Now') : col.label}
                    </text>
                  </g>
                )
              })
              : singleCycles.map((cycle, idx) => {
                const slotW = barPlotWidth / singleCycles.length
                const cx = (idx + 0.5) * slotW
                const barW = Math.min(34, Math.max(18, slotW * 0.54))
                const barH = Math.max(4, (cycle.burnRate / maxRate) * barInnerH)
                const y = barPadT + barInnerH - barH
                const fill = cycle.paceTone === 'danger' || cycle.paceTone === 'exhausted'
                  ? '#dc2626'
                  : cycle.paceTone === 'warning'
                  ? '#d97706'
                  : primary.color
                const selected = cycle.id === selectedSingleCycle.id
                return (
                  <g
                    key={cycle.id}
                    className="cxq-cycle-bar-group"
                    data-cycle-id={cycle.id}
                    onMouseEnter={() => setSelectedCycleId(cycle.id)}
                    onClick={() => setSelectedCycleId(cycle.id)}
                  >
                    <rect
                      x={cx - barW / 2}
                      y={y}
                      width={barW}
                      height={barH}
                      rx="4"
                      fill={fill}
                      fillOpacity={selected ? 0.96 : cycle.isCurrent ? 0.85 : 0.62}
                    >
                      <title>
                        {`${cycle.label} · ${cycle.burnRate.toFixed(1)}%/${unitLabel} · ${
                          zh
                            ? `峰值已用 ${Math.round(cycle.peakUsedPercent)}%`
                            : `peak ${Math.round(cycle.peakUsedPercent)}% used`
                        }`}
                      </title>
                    </rect>
                    <text
                      x={cx}
                      y={Math.max(11, y - 4)}
                      fill="var(--cx-text)"
                      fontSize="10"
                      textAnchor="middle"
                    >
                      {cycle.burnRate.toFixed(1)}%
                    </text>
                    <text
                      x={cx}
                      y={barSvgHeight - 7}
                      fill={selected ? 'var(--cx-text)' : 'var(--cx-muted)'}
                      fontSize="9.5"
                      textAnchor="middle"
                    >
                      {cycle.isCurrent ? (zh ? '当前' : 'Now') : cycle.label}
                    </text>
                  </g>
                )
              })}
          </svg>
        </div>
      </div>

      <div className="cxq-cycle-scroll" ref={lineScrollRef} data-quota-trend-scroll="true">
        <svg
          className="cxq-history-svg"
          style={{ width: `${lineWidth}px`, minWidth: '100%', height: `${lineHeight}px` }}
          viewBox={`0 0 ${lineWidth} ${lineHeight}`}
          role="img"
          aria-label={zh ? '多周期剩余额度趋势与速率预估' : 'Multi-cycle remaining quota trend and forecast'}
          onMouseMove={handleTrendMouseMove}
          onMouseLeave={() => setHoveredTs(undefined)}
        >
          <defs>
            {bucketAnalyses.map(series => (
              <linearGradient
                key={`grad-${series.seriesId}`}
                id={`cxq-grad-${bucketKeySafe}-${series.idx}`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop
                  offset="0%"
                  stopColor={series.color}
                  stopOpacity={series.idx === 0 ? '0.2' : '0.08'}
                />
                <stop offset="100%" stopColor={series.color} stopOpacity="0.01" />
              </linearGradient>
            ))}
          </defs>
          {[0, 50, 100].map(tick => (
            <g key={tick}>
              <line
                x1={padL}
                y1={yOf(tick)}
                x2={lineWidth - padR}
                y2={yOf(tick)}
                stroke="var(--cx-border)"
                strokeDasharray={tick === 50 ? '3 3' : undefined}
                strokeWidth="1"
              />
              <text x={padL - 6} y={yOf(tick) + 3} fill="var(--cx-muted)" fontSize="10" textAnchor="end">
                {tick}%
              </text>
            </g>
          ))}

          {separatorCycles.slice(1).map(cycle => {
            const x = xOf(cycle.startMs)
            return (
              <line
                key={`sep-${cycle.id}`}
                x1={x}
                y1={padT}
                x2={x}
                y2={padT + plotH}
                stroke="var(--cx-border)"
                strokeDasharray="2 3"
                strokeWidth="1"
              />
            )
          })}

          {hoveredTs !== undefined
            ? (
              <line
                x1={xOf(hoveredTs)}
                y1={padT}
                x2={xOf(hoveredTs)}
                y2={padT + plotH}
                stroke="var(--cx-muted)"
                strokeOpacity="0.45"
                strokeDasharray="2 2"
                strokeWidth="1"
              />
            )
            : null}

          {bucketAnalyses.map(series => (
            <g key={`series-${series.seriesId}`} data-quota-trend-series={series.seriesId}>
              {series.analysis.cycles.map(cycle => {
                if (cycle.points.length === 0) return null
                const coords = cycle.points.map(pt => ({ x: xOf(pt.ts), y: yOf(pt.remainingPercent) }))
                if (coords.length < 2) {
                  return (
                    <circle
                      key={`solo-${cycle.id}`}
                      cx={coords[0]!.x}
                      cy={coords[0]!.y}
                      r="3"
                      fill={series.color}
                    />
                  )
                }
                const d = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
                const areaD = `${d} L ${coords.at(-1)!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${
                  coords[0]!.x.toFixed(1)
                } ${(padT + plotH).toFixed(1)} Z`
                return (
                  <g key={`curve-${cycle.id}`}>
                    <path d={areaD} fill={`url(#cxq-grad-${bucketKeySafe}-${series.idx})`} />
                    <path
                      d={d}
                      fill="none"
                      stroke={series.color}
                      strokeWidth="2"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                  </g>
                )
              })}

              {series.analysis.forecast
                ? (
                  <g data-quota-forecast-line="true" data-quota-forecast-series={series.seriesId}>
                    <line
                      x1={xOf(series.analysis.forecast.fromMs)}
                      y1={yOf(series.analysis.forecast.fromRemainingPercent)}
                      x2={xOf(series.analysis.forecast.toMs)}
                      y2={yOf(series.analysis.forecast.toRemainingPercent)}
                      stroke={series.analysis.forecast.exhaustAtMs !== undefined ? '#dc2626' : series.color}
                      strokeWidth="2"
                      strokeDasharray="5 4"
                      strokeLinecap="round"
                    />
                    <circle
                      cx={xOf(series.analysis.forecast.toMs)}
                      cy={yOf(series.analysis.forecast.toRemainingPercent)}
                      r="4"
                      fill="var(--cx-surface)"
                      stroke={series.analysis.forecast.exhaustAtMs !== undefined ? '#dc2626' : series.color}
                      strokeWidth="2"
                    >
                      <title>{formatForecastSummary(series.analysis.forecast, unitLabel, zh) ?? ''}</title>
                    </circle>
                  </g>
                )
                : null}

              {series.allPoints.map((pt, i) => {
                const isHovered = hoveredMatches.some(
                  m => m.series.seriesId === series.seriesId && m.point.ts === pt.ts,
                )
                return (
                  <circle
                    key={`${series.seriesId}-${pt.fetchedAt}-${i}`}
                    cx={xOf(pt.ts)}
                    cy={yOf(pt.remainingPercent)}
                    r={isHovered ? 4 : 2.25}
                    fill={series.color}
                    data-quota-series-point={series.seriesId}
                    onMouseEnter={() => setHoveredTs(pt.ts)}
                  >
                    <title>
                      {`${isMultiSeries ? `${series.seriesName} · ` : ''}${
                        formatTimestampCompact(pt.fetchedAt, locale) ?? pt.fetchedAt
                      } · ${
                        zh
                          ? `剩余 ${Math.round(pt.remainingPercent)}% / 已用 ${Math.round(pt.usedPercent)}%`
                          : `${Math.round(pt.remainingPercent)}% left / ${Math.round(pt.usedPercent)}% used`
                      }`}
                    </title>
                  </circle>
                )
              })}
            </g>
          ))}

          <text x={padL} y={lineHeight - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="start">
            {startLabel}
          </text>
          <text x={lineWidth - padR} y={lineHeight - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="end">
            {endLabel}
          </text>
        </svg>
      </div>

      <div className="cxq-history-legend">
        {bucketAnalyses.map(series => {
          const currentRate = series.analysis.cycles.at(-1)?.burnRate ?? 0
          return (
            <span
              key={`legend-${series.seriesId}`}
              className="cxq-history-legend-item"
              data-quota-series-legend={series.seriesId}
            >
              <span className="cxq-history-swatch" style={{ background: series.color }} aria-hidden="true" />
              <span>
                {isMultiSeries
                  ? `${series.seriesName} · ${currentRate.toFixed(1)}%/${unitLabel}`
                  : series.analysis.label}
              </span>
            </span>
          )
        })}
        {!isMultiSeries
          ? (() => {
            const summary = formatForecastSummary(primary.analysis.forecast, unitLabel, zh)
            if (!summary) return null
            return (
              <span className="cxq-history-legend-item" data-quota-forecast-summary="true">
                <span
                  className="cxq-history-swatch cxq-history-swatch--dashed"
                  style={{
                    borderTopColor: primary.analysis.forecast?.exhaustAtMs !== undefined ? '#dc2626' : primary.color,
                  }}
                  aria-hidden="true"
                />
                <span>{summary}</span>
              </span>
            )
          })()
          : bucketAnalyses.map(series => {
            const summary = formatForecastSummary(series.analysis.forecast, unitLabel, zh)
            if (!summary) return null
            return (
              <span
                key={`fc-${series.seriesId}`}
                className="cxq-history-legend-item"
                data-quota-forecast-summary={series.seriesId}
              >
                <span
                  className="cxq-history-swatch cxq-history-swatch--dashed"
                  style={{
                    borderTopColor: series.analysis.forecast?.exhaustAtMs !== undefined ? '#dc2626' : series.color,
                  }}
                  aria-hidden="true"
                />
                <span>{`${series.seriesName}: ${summary}`}</span>
              </span>
            )
          })}
        {hoveredTs !== undefined && hoveredMatches.length > 0
          ? (
            <span className="cxq-cycle-readout" data-quota-history-tooltip="true">
              {formatTimestampCompact(new Date(hoveredTs).toISOString(), locale) ?? ''} · {hoveredMatches
                .map(({ series, point }) => {
                  const prefix = isMultiSeries ? `${series.seriesName} ` : ''
                  return zh
                    ? `${prefix}剩余 ${Math.round(point.remainingPercent)}% / 已用 ${Math.round(point.usedPercent)}%`
                    : `${prefix}${Math.round(point.remainingPercent)}% left / ${Math.round(point.usedPercent)}% used`
                })
                .join(' · ')}
            </span>
          )
          : null}
      </div>
    </div>
  )
}

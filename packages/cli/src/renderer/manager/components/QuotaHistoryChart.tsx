import { useEffect, useMemo, useRef, useState } from 'react'
import type { QuotaBalance, QuotaHistoryPoint, QuotaWindow } from '../../../quota/types.js'
import { formatDurationShort, formatTimestampCompact } from './quota-format.js'
import { analyzeCostHistory, analyzeQuotaWindowCycles } from './quota-history-cycles.js'

const SERIES_COLORS = ['#16a34a', '#2563eb', '#d97706', '#7c3aed', '#0891b2'] as const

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
  const [hoveredIdx, setHoveredIdx] = useState<number | undefined>(undefined)

  const series = useMemo(() => {
    const map = new Map<string, { readonly id: string; readonly label: string; readonly windowSeconds: number }>()
    for (const point of points) {
      for (const win of point.windows) {
        if (!map.has(win.id)) {
          const secs = win.windowSeconds
            ?? (win.label.includes('7d') ? 604_800 : win.label.includes('30d') ? 2_592_000 : 18_000)
          map.set(win.id, { id: win.id, label: win.label, windowSeconds: secs })
        }
      }
    }
    return [...map.values()].sort((a, b) => b.windowSeconds - a.windowSeconds)
  }, [points])

  const [selectedSeriesId, setSelectedSeriesId] = useState<string | undefined>(undefined)
  const activeSeriesId = useMemo(() => {
    if (selectedSeriesId && series.some(s => s.id === selectedSeriesId)) return selectedSeriesId
    return series[0]?.id
  }, [selectedSeriesId, series])

  const activeWindow = useMemo(
    () => activeWindows?.find(w => w.id === activeSeriesId),
    [activeSeriesId, activeWindows],
  )

  const analysis = useMemo(
    () => activeSeriesId ? analyzeQuotaWindowCycles(points, activeSeriesId, activeWindow) : undefined,
    [points, activeSeriesId, activeWindow],
  )

  useEffect(() => {
    setSelectedCycleId(undefined)
    setHoveredIdx(undefined)
    if (barScrollRef.current) barScrollRef.current.scrollLeft = barScrollRef.current.scrollWidth
    if (lineScrollRef.current) lineScrollRef.current.scrollLeft = lineScrollRef.current.scrollWidth
  }, [activeSeriesId, analysis?.cycles.length])

  const hasCostOnly = series.length === 0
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

  if (!analysis || analysis.cycles.length === 0) {
    return (
      <p className="cxr-quota-note" data-quota-history-empty="true">
        {zh
          ? '已开始记录基线采样（当前采样不足），后续刷新将自动绘制周期速率与趋势图。'
          : 'Baseline sampling started. Cycle burn-rate bars and trend chart will appear after subsequent refreshes.'}
      </p>
    )
  }

  const seriesIndex = Math.max(0, series.findIndex(s => s.id === analysis.seriesId))
  const accentColor = SERIES_COLORS[seriesIndex % SERIES_COLORS.length]!
  const unitLabel = analysis.rateUnit === 'day' ? (zh ? '天' : 'd') : (zh ? '小时' : 'h')
  const cycles = analysis.cycles
  const maxRate = Math.max(10, ...cycles.map(c => c.burnRate))
  const barColWidth = analysis.rateUnit === 'day' ? 76 : 64
  const barPlotWidth = Math.max(320, cycles.length * barColWidth)
  const barSvgHeight = 128
  const barPadT = 18
  const barPadB = 24
  const barInnerH = barSvgHeight - barPadT - barPadB

  const selectedCycle = cycles.find(c => c.id === selectedCycleId) ?? cycles.at(-1)!
  const totalPoints = cycles.flatMap(c => c.points)
  const lineWidth = Math.max(520, cycles.length * 140)
  const lineHeight = 168
  const padL = 38
  const padR = 18
  const padT = 14
  const padB = 24
  const plotW = lineWidth - padL - padR
  const plotH = lineHeight - padT - padB
  const spanT = Math.max(1, analysis.domainMaxMs - analysis.domainMinMs)
  const xOf = (ms: number) => padL + ((ms - analysis.domainMinMs) / spanT) * plotW
  const yOf = (remPct: number) => padT + plotH - (Math.max(0, Math.min(100, remPct)) / 100) * plotH
  const hoveredPoint = hoveredIdx !== undefined ? totalPoints[hoveredIdx] : undefined

  const forecast = analysis.forecast
  const forecastSummary = (() => {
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
  })()

  return (
    <div className="cxq-history-wrap" data-quota-history-chart="true">
      {series.length > 1
        ? (
          <div className="cxq-series-switcher" role="tablist" aria-label={zh ? '选择配额周期' : 'Select quota window'}>
            {series.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                className="cxq-series-tab"
                aria-selected={item.id === analysis.seriesId}
                data-quota-series-tab={item.id}
                onClick={() => setSelectedSeriesId(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        )
        : null}

      <div className="cxq-cycle-panel" data-quota-cycle-bars="true">
        <div className="cxq-cycle-panel-head">
          <span className="cxq-cycle-subtitle">
            {zh ? `周期消耗速率 (${cycles.length} 个周期)` : `Burn rate per cycle (${cycles.length})`}
          </span>
          <span className="cxq-cycle-readout" data-quota-cycle-readout="true">
            {selectedCycle.label} · {selectedCycle.burnRate.toFixed(1)}%/{unitLabel} · {zh
              ? `峰值已用 ${Math.round(selectedCycle.peakUsedPercent)}%`
              : `peak ${Math.round(selectedCycle.peakUsedPercent)}% used`}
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
            {cycles.map((cycle, idx) => {
              const slotW = barPlotWidth / cycles.length
              const cx = (idx + 0.5) * slotW
              const barW = Math.min(34, Math.max(18, slotW * 0.54))
              const barH = Math.max(4, (cycle.burnRate / maxRate) * barInnerH)
              const y = barPadT + barInnerH - barH
              const fill = cycle.paceTone === 'danger' || cycle.paceTone === 'exhausted'
                ? '#dc2626'
                : cycle.paceTone === 'warning'
                ? '#d97706'
                : accentColor
              const selected = cycle.id === selectedCycle.id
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
          onMouseLeave={() => setHoveredIdx(undefined)}
        >
          <defs>
            <linearGradient id={`cxq-grad-${seriesIndex}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={accentColor} stopOpacity="0.22" />
              <stop offset="100%" stopColor={accentColor} stopOpacity="0.02" />
            </linearGradient>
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

          {cycles.slice(1).map(cycle => {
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

          {cycles.map(cycle => {
            if (cycle.points.length === 0) return null
            const coords = cycle.points.map(pt => ({ x: xOf(pt.ts), y: yOf(pt.remainingPercent) }))
            if (coords.length < 2) {
              return (
                <circle
                  key={`solo-${cycle.id}`}
                  cx={coords[0]!.x}
                  cy={coords[0]!.y}
                  r="3"
                  fill={accentColor}
                />
              )
            }
            const d = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
            const areaD = `${d} L ${coords.at(-1)!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${
              coords[0]!.x.toFixed(1)
            } ${(padT + plotH).toFixed(1)} Z`
            return (
              <g key={`curve-${cycle.id}`}>
                <path d={areaD} fill={`url(#cxq-grad-${seriesIndex})`} />
                <path
                  d={d}
                  fill="none"
                  stroke={accentColor}
                  strokeWidth="2"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              </g>
            )
          })}

          {forecast
            ? (
              <g data-quota-forecast-line="true">
                <line
                  x1={xOf(forecast.fromMs)}
                  y1={yOf(forecast.fromRemainingPercent)}
                  x2={xOf(forecast.toMs)}
                  y2={yOf(forecast.toRemainingPercent)}
                  stroke={forecast.exhaustAtMs !== undefined ? '#dc2626' : accentColor}
                  strokeWidth="2"
                  strokeDasharray="5 4"
                  strokeLinecap="round"
                />
                <circle
                  cx={xOf(forecast.toMs)}
                  cy={yOf(forecast.toRemainingPercent)}
                  r="4"
                  fill="var(--cx-surface)"
                  stroke={forecast.exhaustAtMs !== undefined ? '#dc2626' : accentColor}
                  strokeWidth="2"
                >
                  <title>{forecastSummary ?? ''}</title>
                </circle>
              </g>
            )
            : null}

          {totalPoints.map((pt, i) => (
            <circle
              key={`${pt.fetchedAt}-${i}`}
              cx={xOf(pt.ts)}
              cy={yOf(pt.remainingPercent)}
              r={hoveredIdx === i ? 4 : 2.25}
              fill={accentColor}
              onMouseEnter={() => setHoveredIdx(i)}
            >
              <title>
                {`${formatTimestampCompact(pt.fetchedAt, locale) ?? pt.fetchedAt} · ${
                  zh
                    ? `剩余 ${Math.round(pt.remainingPercent)}% / 已用 ${Math.round(pt.usedPercent)}%`
                    : `${Math.round(pt.remainingPercent)}% left / ${Math.round(pt.usedPercent)}% used`
                }`}
              </title>
            </circle>
          ))}

          <text x={padL} y={lineHeight - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="start">
            {formatTimestampCompact(totalPoints[0]?.fetchedAt, locale) ?? ''}
          </text>
          <text x={lineWidth - padR} y={lineHeight - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="end">
            {forecast
              ? formatTimestampCompact(new Date(forecast.toMs).toISOString(), locale) ?? ''
              : formatTimestampCompact(totalPoints.at(-1)?.fetchedAt, locale) ?? ''}
          </text>
        </svg>
      </div>

      <div className="cxq-history-legend">
        <span className="cxq-history-legend-item">
          <span className="cxq-history-swatch" style={{ background: accentColor }} aria-hidden="true" />
          <span>{analysis.label}</span>
        </span>
        {forecastSummary
          ? (
            <span className="cxq-history-legend-item" data-quota-forecast-summary="true">
              <span
                className="cxq-history-swatch cxq-history-swatch--dashed"
                style={{ borderTopColor: forecast?.exhaustAtMs !== undefined ? '#dc2626' : accentColor }}
                aria-hidden="true"
              />
              <span>{forecastSummary}</span>
            </span>
          )
          : null}
        {hoveredPoint
          ? (
            <span className="cxq-cycle-readout" data-quota-history-tooltip="true">
              {formatTimestampCompact(hoveredPoint.fetchedAt, locale) ?? hoveredPoint.fetchedAt} · {zh
                ? `剩余 ${Math.round(hoveredPoint.remainingPercent)}% / 已用 ${Math.round(hoveredPoint.usedPercent)}%`
                : `${Math.round(hoveredPoint.remainingPercent)}% left / ${Math.round(hoveredPoint.usedPercent)}% used`}
            </span>
          )
          : null}
      </div>
    </div>
  )
}

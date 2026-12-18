import { useMemo, useState } from 'react'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import type { UsageOverviewRange } from '../../../../usage-overview-contracts.js'
import {
  type ActivityCalendarDayCell,
  type ActivityCalendarModel,
  type ActivityCalendarWeekBucket,
  type HeatmapIntensityLevel,
  type UsageActivityViewMode,
} from './activity-calendar.js'
import {
  formatCompactTokens,
  formatCostEstimateValue,
  formatExactTokens,
  formatPercent,
  formatShortDate,
} from './formatters.js'
import { usageCopy, type UsageCopyKey } from './usage-copy.js'

const MODE_OPTIONS: readonly {
  readonly id: UsageActivityViewMode
  readonly copyKey: UsageCopyKey
}[] = [
  { id: 'daily', copyKey: 'usage.activity.modeDaily' },
  { id: 'weekly', copyKey: 'usage.activity.modeWeekly' },
  { id: 'cumulative', copyKey: 'usage.activity.modeCumulative' },
]

const HEATMAP_LEVELS: readonly HeatmapIntensityLevel[] = [0, 1, 2, 3, 4]

// Geometry for the 52/53-week rounded-dot grid
const CELL_SIZE = 13
const CELL_GAP = 3.5
const CELL_STEP = CELL_SIZE + CELL_GAP
const CELL_RADIUS = 3.5
const GRID_PAD_X = 6
const GRID_PAD_TOP = 6
const MONTH_LABEL_HEIGHT = 22

// Geometry for weekly bar & cumulative area views (matches same outer width feel)
const CHART_WIDTH = 940
const CHART_HEIGHT = 148
const CHART_PAD_LEFT = 46
const CHART_PAD_RIGHT = 12
const CHART_PAD_TOP = 12
const CHART_PAD_BOTTOM = 24
const CHART_PLOT_W = CHART_WIDTH - CHART_PAD_LEFT - CHART_PAD_RIGHT
const CHART_PLOT_H = CHART_HEIGHT - CHART_PAD_TOP - CHART_PAD_BOTTOM

function niceScaleMax(rawMax: number): number {
  if (rawMax <= 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(rawMax))
  const normalized = rawMax / magnitude
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
  const step = steps.find(candidate => normalized <= candidate) ?? 10
  return step * magnitude
}

export function UsageActivityHeatmap({
  calendar,
  range,
  locale,
  hydrating = false,
  skeleton = false,
}: {
  readonly calendar: ActivityCalendarModel
  readonly range: UsageOverviewRange
  readonly locale: string
  readonly hydrating?: boolean
  readonly skeleton?: boolean
}) {
  const [mode, setMode] = useState<UsageActivityViewMode>('daily')
  const [hoveredDay, setHoveredDay] = useState<ActivityCalendarDayCell | null>(null)
  const [hoveredWeek, setHoveredWeek] = useState<ActivityCalendarWeekBucket | null>(null)
  const [hoveredCumulativeIndex, setHoveredCumulativeIndex] = useState<number | null>(null)

  const t = (key: UsageCopyKey) => usageCopy(locale, key)
  const highlightSelectedRange = range !== 'all'

  const gridWidth = GRID_PAD_X * 2 + calendar.weekCount * CELL_STEP - CELL_GAP
  const gridHeight = GRID_PAD_TOP + 7 * CELL_STEP - CELL_GAP + MONTH_LABEL_HEIGHT

  const weekMax = useMemo(
    () => niceScaleMax(calendar.weeklyBuckets.reduce((max, w) => Math.max(max, w.totalTokens), 0)),
    [calendar.weeklyBuckets],
  )

  const cumulativeMax = useMemo(
    () => niceScaleMax(calendar.cumulativePoints.at(-1)?.cumulativeTokens ?? 0),
    [calendar.cumulativePoints],
  )

  const cumulativeGeometry = useMemo(() => {
    const points = calendar.cumulativePoints
    const count = Math.max(1, points.length)
    const coords = points.map((pt, idx) => {
      const x = CHART_PAD_LEFT + (count === 1 ? CHART_PLOT_W : (idx / (count - 1)) * CHART_PLOT_W)
      const y = CHART_PAD_TOP + CHART_PLOT_H - (pt.cumulativeTokens / cumulativeMax) * CHART_PLOT_H
      return { x, y, pt }
    })
    const linePath = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ')
    const baseY = (CHART_PAD_TOP + CHART_PLOT_H).toFixed(1)
    const areaPath = coords.length > 0
      ? `${linePath} L${coords.at(-1)!.x.toFixed(1)},${baseY} L${coords[0]!.x.toFixed(1)},${baseY} Z`
      : ''
    return { coords, linePath, areaPath }
  }, [calendar.cumulativePoints, cumulativeMax])

  const activeCumulative = hoveredCumulativeIndex !== null
    ? cumulativeGeometry.coords[hoveredCumulativeIndex]
    : undefined

  const clearHover = () => {
    setHoveredDay(null)
    setHoveredWeek(null)
    setHoveredCumulativeIndex(null)
  }

  return (
    <section
      className="cxf-section"
      aria-label={t('usage.activity.title')}
      data-usage-activity-section="true"
    >
      <div className="cxmu-section-header">
        <div className="cxmu-activity-heading">
          <h3 className="cxmu-section-title">{t('usage.activity.title')}</h3>
          {hydrating
            ? (
              <span className="cxmu-activity-hydrating" data-usage-calendar-hydrating="true">
                <span className="cxmu-progress-dot" aria-hidden="true" />
                <span>{t('usage.progress.calendarHydrating')}</span>
              </span>
            )
            : null}
        </div>

        <RadioGroup
          className="cxf-segmented cxmu-activity-mode-toggle"
          theme="button"
          variant="primary-filled"
          size="small"
          aria-label={t('usage.activity.modeLabel')}
          value={mode}
          onChange={value => {
            if (value === 'daily' || value === 'weekly' || value === 'cumulative') {
              clearHover()
              setMode(value)
            }
          }}
        >
          {MODE_OPTIONS.map(opt => (
            <Radio.Button key={opt.id} value={opt.id} data-usage-activity-mode={opt.id}>
              {t(opt.copyKey)}
            </Radio.Button>
          ))}
        </RadioGroup>
      </div>

      <div className="cxf-form-grid">
        <div className="cxmu-activity-card" onMouseLeave={clearHover}>
          {skeleton
            ? (
              <div className="cxmu-activity-skeleton" data-usage-activity-skeleton="true" aria-hidden="true">
                <div className="cxmu-skeleton-heatmap-grid">
                  {Array.from({ length: 7 * 26 }, (_, idx) => (
                    <span
                      key={idx}
                      className="cxmu-skeleton-cell"
                      style={{ animationDelay: `${(idx % 13) * 45}ms` }}
                    />
                  ))}
                </div>
                <div className="cxmu-activity-footer">
                  <span className="cxmu-skeleton-line cxmu-skeleton-line--wide" />
                  <span className="cxmu-skeleton-line cxmu-skeleton-line--short" />
                </div>
              </div>
            )
            : (
              <>
                {mode === 'daily'
                  ? (
                    <div className="cxmu-heatmap-scroll">
                      <svg
                        className="cxmu-heatmap-svg"
                        viewBox={`0 0 ${gridWidth} ${gridHeight}`}
                        role="img"
                        aria-label={t('usage.activity.title')}
                        data-usage-heatmap-view="daily"
                      >
                        {calendar.weeks.map((week, wIdx) => (
                          <g key={wIdx} transform={`translate(${GRID_PAD_X + wIdx * CELL_STEP}, ${GRID_PAD_TOP})`}>
                            {week.map((cell, dIdx) => {
                              if (!cell.inWindow) {
                                return null
                              }
                              const isHovered = hoveredDay?.date === cell.date
                              return (
                                <rect
                                  key={cell.date}
                                  className="cxmu-heatmap-cell"
                                  x={0}
                                  y={dIdx * CELL_STEP}
                                  width={CELL_SIZE}
                                  height={CELL_SIZE}
                                  rx={CELL_RADIUS}
                                  ry={CELL_RADIUS}
                                  data-level={cell.level}
                                  data-in-range={highlightSelectedRange && cell.inSelectedRange ? 'true' : undefined}
                                  data-outside-range={highlightSelectedRange && !cell.inSelectedRange
                                    ? 'true'
                                    : undefined}
                                  data-active={isHovered ? 'true' : undefined}
                                  data-usage-heatmap-day={cell.date}
                                  tabIndex={0}
                                  aria-label={`${cell.date}: ${formatExactTokens(cell.totalTokens, locale)}`}
                                  onMouseEnter={() => setHoveredDay(cell)}
                                  onFocus={() =>
                                    setHoveredDay(cell)}
                                  onBlur={() =>
                                    setHoveredDay(prev => (prev?.date === cell.date ? null : prev))}
                                />
                              )
                            })}
                          </g>
                        ))}
                        {calendar.monthLabels.map(m => (
                          <text
                            key={`${m.year}-${m.month}-${m.weekIndex}`}
                            className="cxmu-heatmap-month-label"
                            x={GRID_PAD_X + m.weekIndex * CELL_STEP}
                            y={GRID_PAD_TOP + 7 * CELL_STEP + 13}
                            data-usage-heatmap-month={m.label}
                          >
                            {m.label}
                          </text>
                        ))}
                      </svg>
                    </div>
                  )
                  : mode === 'weekly'
                  ? (
                    <svg
                      className="cxmu-activity-chart-svg"
                      viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                      role="img"
                      aria-label={t('usage.activity.modeWeekly')}
                      data-usage-heatmap-view="weekly"
                    >
                      {[0, 0.5, 1].map(fraction => {
                        const y = CHART_PAD_TOP + CHART_PLOT_H * (1 - fraction)
                        const val = Math.round(weekMax * fraction)
                        return (
                          <g key={fraction}>
                            <line
                              className="cxmu-chart-gridline"
                              x1={CHART_PAD_LEFT}
                              x2={CHART_WIDTH - CHART_PAD_RIGHT}
                              y1={y}
                              y2={y}
                            />
                            <text
                              className="cxmu-chart-axis-text"
                              x={CHART_PAD_LEFT - 8}
                              y={y + 3.5}
                              textAnchor="end"
                            >
                              {fraction === 0 ? '0' : formatCompactTokens(val)}
                            </text>
                          </g>
                        )
                      })}
                      {calendar.weeklyBuckets.map((week, idx) => {
                        const slotW = CHART_PLOT_W / Math.max(1, calendar.weeklyBuckets.length)
                        const barW = Math.max(4, Math.min(13, slotW * 0.68))
                        const slotX = CHART_PAD_LEFT + idx * slotW
                        const barX = slotX + (slotW - barW) / 2
                        const barH = week.totalTokens > 0
                          ? Math.max(3, (week.totalTokens / weekMax) * CHART_PLOT_H)
                          : 2
                        const barY = CHART_PAD_TOP + CHART_PLOT_H - barH
                        const isHovered = hoveredWeek?.weekIndex === week.weekIndex
                        return (
                          <g
                            key={week.weekIndex}
                            className="cxmu-week-bar-group"
                            data-usage-heatmap-week={week.startDate}
                            data-active={isHovered ? 'true' : undefined}
                            tabIndex={0}
                            aria-label={`${week.startDate} ~ ${week.endDate}: ${
                              formatExactTokens(week.totalTokens, locale)
                            }`}
                            onMouseEnter={() => setHoveredWeek(week)}
                            onFocus={() => setHoveredWeek(week)}
                            onBlur={() => setHoveredWeek(prev => (prev?.weekIndex === week.weekIndex ? null : prev))}
                          >
                            <rect
                              className="cxmu-chart-bar-bg"
                              x={slotX + 0.5}
                              y={CHART_PAD_TOP}
                              width={Math.max(2, slotW - 1)}
                              height={CHART_PLOT_H}
                              rx={3}
                              fill="transparent"
                            />
                            <rect
                              className="cxmu-week-bar"
                              x={barX}
                              y={barY}
                              width={barW}
                              height={barH}
                              rx={Math.min(3.5, barW / 2)}
                              data-level={week.level}
                              data-in-range={highlightSelectedRange && week.inSelectedRange ? 'true' : undefined}
                            />
                            <rect
                              className="cxmu-chart-bar-hit"
                              x={slotX}
                              y={CHART_PAD_TOP}
                              width={slotW}
                              height={CHART_PLOT_H}
                            />
                          </g>
                        )
                      })}
                      {calendar.monthLabels.map(m => {
                        const slotW = CHART_PLOT_W / Math.max(1, calendar.weeklyBuckets.length)
                        return (
                          <text
                            key={`${m.year}-${m.month}-${m.weekIndex}`}
                            className="cxmu-heatmap-month-label"
                            x={CHART_PAD_LEFT + m.weekIndex * slotW}
                            y={CHART_HEIGHT - 5}
                          >
                            {m.label}
                          </text>
                        )
                      })}
                    </svg>
                  )
                  : (
                    <svg
                      className="cxmu-activity-chart-svg"
                      viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                      role="img"
                      aria-label={t('usage.activity.modeCumulative')}
                      data-usage-heatmap-view="cumulative"
                    >
                      <defs>
                        <linearGradient id="cxmu-cumulative-grad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" className="cxmu-cumulative-stop-top" />
                          <stop offset="100%" className="cxmu-cumulative-stop-bottom" />
                        </linearGradient>
                      </defs>
                      {[0, 0.5, 1].map(fraction => {
                        const y = CHART_PAD_TOP + CHART_PLOT_H * (1 - fraction)
                        const val = Math.round(cumulativeMax * fraction)
                        return (
                          <g key={fraction}>
                            <line
                              className="cxmu-chart-gridline"
                              x1={CHART_PAD_LEFT}
                              x2={CHART_WIDTH - CHART_PAD_RIGHT}
                              y1={y}
                              y2={y}
                            />
                            <text
                              className="cxmu-chart-axis-text"
                              x={CHART_PAD_LEFT - 8}
                              y={y + 3.5}
                              textAnchor="end"
                            >
                              {fraction === 0 ? '0' : formatCompactTokens(val)}
                            </text>
                          </g>
                        )
                      })}
                      {cumulativeGeometry.areaPath
                        ? <path className="cxmu-cumulative-area" d={cumulativeGeometry.areaPath} />
                        : null}
                      {cumulativeGeometry.linePath
                        ? <path className="cxmu-cumulative-line" d={cumulativeGeometry.linePath} />
                        : null}
                      {activeCumulative
                        ? (
                          <g className="cxmu-cumulative-focus" aria-hidden="true">
                            <line
                              className="cxmu-cumulative-crosshair"
                              x1={activeCumulative.x}
                              x2={activeCumulative.x}
                              y1={CHART_PAD_TOP}
                              y2={CHART_PAD_TOP + CHART_PLOT_H}
                            />
                            <circle
                              className="cxmu-cumulative-dot"
                              cx={activeCumulative.x}
                              cy={activeCumulative.y}
                              r={4}
                            />
                          </g>
                        )
                        : null}
                      {cumulativeGeometry.coords.map((coord, idx) => {
                        const hitW = CHART_PLOT_W / Math.max(1, cumulativeGeometry.coords.length)
                        return (
                          <rect
                            key={coord.pt.date}
                            className="cxmu-chart-bar-hit"
                            x={coord.x - hitW / 2}
                            y={CHART_PAD_TOP}
                            width={Math.max(2, hitW)}
                            height={CHART_PLOT_H}
                            data-usage-cumulative-day={coord.pt.date}
                            tabIndex={idx % 30 === 0 || idx === cumulativeGeometry.coords.length - 1 ? 0 : -1}
                            aria-label={`${coord.pt.date}: ${formatExactTokens(coord.pt.cumulativeTokens, locale)}`}
                            onMouseEnter={() => setHoveredCumulativeIndex(idx)}
                            onFocus={() => setHoveredCumulativeIndex(idx)}
                            onBlur={() => setHoveredCumulativeIndex(prev => (prev === idx ? null : prev))}
                          />
                        )
                      })}
                      {calendar.monthLabels.map(m => {
                        const slotW = CHART_PLOT_W / Math.max(1, calendar.weekCount)
                        return (
                          <text
                            key={`${m.year}-${m.month}-${m.weekIndex}`}
                            className="cxmu-heatmap-month-label"
                            x={CHART_PAD_LEFT + m.weekIndex * slotW}
                            y={CHART_HEIGHT - 5}
                          >
                            {m.label}
                          </text>
                        )
                      })}
                    </svg>
                  )}

                {hoveredDay && mode === 'daily'
                  ? (
                    <DailyHeatmapTooltip
                      cell={hoveredDay}
                      weekCount={calendar.weekCount}
                      locale={locale}
                      t={t}
                    />
                  )
                  : null}

                {hoveredWeek && mode === 'weekly'
                  ? (
                    <WeeklyHeatmapTooltip
                      week={hoveredWeek}
                      weekCount={calendar.weekCount}
                      locale={locale}
                      t={t}
                    />
                  )
                  : null}

                {activeCumulative && mode === 'cumulative'
                  ? (
                    <div
                      className="cxmu-chart-tooltip"
                      role="tooltip"
                      data-usage-activity-tooltip="true"
                      style={hoveredCumulativeIndex !== null
                          && hoveredCumulativeIndex > calendar.cumulativePoints.length * 0.55
                        ? { left: 16 }
                        : { right: 16 }}
                    >
                      <div className="cxmu-chart-tooltip-date">{activeCumulative.pt.date}</div>
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">{t('usage.activity.cumulativeTotal')}</span>
                        <span className="cxmu-chart-tooltip-val">
                          {formatExactTokens(activeCumulative.pt.cumulativeTokens, locale)}
                        </span>
                      </div>
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">{t('usage.activity.dayDelta')}</span>
                        <span className="cxmu-chart-tooltip-val">
                          {activeCumulative.pt.dayTokens > 0
                            ? `+${formatCompactTokens(activeCumulative.pt.dayTokens)}`
                            : '0'}
                        </span>
                      </div>
                    </div>
                  )
                  : null}

                <div className="cxmu-activity-footer" data-usage-activity-footer="true">
                  <div className="cxmu-activity-summary">
                    <span>
                      {t('usage.activity.yearTotal')}{' '}
                      <strong className="cxmu-activity-summary-val">
                        {formatCompactTokens(calendar.metrics.windowTotalTokens)}
                      </strong>
                    </span>
                    <span className="cxmu-activity-sep" aria-hidden="true">·</span>
                    <span>
                      <strong className="cxmu-activity-summary-val">{calendar.metrics.activeDays}</strong>{' '}
                      {t('usage.activity.activeDays')}
                    </span>
                    {calendar.metrics.peakDay
                      ? (
                        <>
                          <span className="cxmu-activity-sep" aria-hidden="true">·</span>
                          <span title={calendar.metrics.peakDay.date}>
                            {t('usage.activity.peakDay')}{' '}
                            <strong className="cxmu-activity-summary-val">
                              {formatCompactTokens(calendar.metrics.peakDay.totalTokens)}
                            </strong>{' '}
                            ({formatShortDate(calendar.metrics.peakDay.date)})
                          </span>
                        </>
                      )
                      : null}
                  </div>

                  {mode === 'cumulative'
                    ? (
                      <div className="cxmu-activity-legend" aria-hidden="true">
                        <span>{t('usage.activity.cumulativeCurve')}</span>
                      </div>
                    )
                    : (
                      <div className="cxmu-activity-legend" aria-hidden="true">
                        <span>{t('usage.activity.less')}</span>
                        <span className="cxmu-activity-legend-cells">
                          {HEATMAP_LEVELS.map(level => (
                            <span key={level} className="cxmu-activity-legend-cell" data-level={level} />
                          ))}
                        </span>
                        <span>{t('usage.activity.more')}</span>
                      </div>
                    )}
                </div>
              </>
            )}
        </div>
      </div>
    </section>
  )
}

function DailyHeatmapTooltip({
  cell,
  weekCount,
  locale,
  t,
}: {
  readonly cell: ActivityCalendarDayCell
  readonly weekCount: number
  readonly locale: string
  readonly t: (key: UsageCopyKey) => string
}) {
  const uncached = Math.max(0, cell.inputTokens - cell.cachedInputTokens)
  const cacheRate = cell.inputTokens > 0 ? cell.cachedInputTokens / cell.inputTokens : 0
  const tooltipOnLeft = cell.weekIndex > weekCount * 0.55

  return (
    <div
      className="cxmu-chart-tooltip"
      role="tooltip"
      data-usage-activity-tooltip="true"
      style={tooltipOnLeft ? { left: 16 } : { right: 16 }}
    >
      <div className="cxmu-chart-tooltip-date">{cell.date}</div>
      {cell.totalTokens <= 0
        ? (
          <div className="cxmu-chart-tooltip-row">
            <span className="cxmu-chart-tooltip-key">{t('usage.activity.noActivity')}</span>
            <span className="cxmu-chart-tooltip-val">0</span>
          </div>
        )
        : (
          <>
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">{t('usage.chart.total')}</span>
              <span className="cxmu-chart-tooltip-val">{formatExactTokens(cell.totalTokens, locale)}</span>
            </div>
            <div className="cxmu-chart-tooltip-divider" />
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">
                <span className="cxmu-legend-dot" data-series="input" />
                <span>{t('usage.chart.legendUncached')}</span>
              </span>
              <span className="cxmu-chart-tooltip-val">{formatCompactTokens(uncached)}</span>
            </div>
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">
                <span className="cxmu-legend-dot" data-series="cached" />
                <span>{t('usage.chart.legendCached')}</span>
              </span>
              <span className="cxmu-chart-tooltip-val">
                {formatCompactTokens(cell.cachedInputTokens)} ({formatPercent(cacheRate)})
              </span>
            </div>
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">
                <span className="cxmu-legend-dot" data-series="output" />
                <span>{t('usage.chart.legendOutput')}</span>
              </span>
              <span className="cxmu-chart-tooltip-val">{formatCompactTokens(cell.outputTokens)}</span>
            </div>
            <div className="cxmu-chart-tooltip-divider" />
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">{t('usage.chart.turnsAndSessions')}</span>
              <span className="cxmu-chart-tooltip-val">
                {cell.sessions} / {cell.turns}
              </span>
            </div>
            {cell.officialCost || cell.platformCost
              ? (
                <>
                  <div className="cxmu-chart-tooltip-divider" />
                  {cell.officialCost
                    ? (
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">{t('usage.table.officialCost')}</span>
                        <span className="cxmu-chart-tooltip-val">{formatCostEstimateValue(cell.officialCost)}</span>
                      </div>
                    )
                    : null}
                  {cell.platformCost
                    ? (
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">{t('usage.table.platformCost')}</span>
                        <span className="cxmu-chart-tooltip-val">{formatCostEstimateValue(cell.platformCost)}</span>
                      </div>
                    )
                    : null}
                </>
              )
              : null}
          </>
        )}
    </div>
  )
}

function WeeklyHeatmapTooltip({
  week,
  weekCount,
  locale,
  t,
}: {
  readonly week: ActivityCalendarWeekBucket
  readonly weekCount: number
  readonly locale: string
  readonly t: (key: UsageCopyKey) => string
}) {
  const uncached = Math.max(0, week.inputTokens - week.cachedInputTokens)
  const cacheRate = week.inputTokens > 0 ? week.cachedInputTokens / week.inputTokens : 0
  const tooltipOnLeft = week.weekIndex > weekCount * 0.55

  return (
    <div
      className="cxmu-chart-tooltip"
      role="tooltip"
      data-usage-activity-tooltip="true"
      style={tooltipOnLeft ? { left: 16 } : { right: 16 }}
    >
      <div className="cxmu-chart-tooltip-date">
        {week.startDate} ~ {week.endDate}
      </div>
      <div className="cxmu-chart-tooltip-row">
        <span className="cxmu-chart-tooltip-key">{t('usage.chart.total')}</span>
        <span className="cxmu-chart-tooltip-val">{formatExactTokens(week.totalTokens, locale)}</span>
      </div>
      <div className="cxmu-chart-tooltip-row">
        <span className="cxmu-chart-tooltip-key">{t('usage.activity.activeDaysInWeek')}</span>
        <span className="cxmu-chart-tooltip-val">{week.activeDays} / 7</span>
      </div>
      {week.totalTokens > 0
        ? (
          <>
            <div className="cxmu-chart-tooltip-divider" />
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">
                <span className="cxmu-legend-dot" data-series="input" />
                <span>{t('usage.chart.legendUncached')}</span>
              </span>
              <span className="cxmu-chart-tooltip-val">{formatCompactTokens(uncached)}</span>
            </div>
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">
                <span className="cxmu-legend-dot" data-series="cached" />
                <span>{t('usage.chart.legendCached')}</span>
              </span>
              <span className="cxmu-chart-tooltip-val">
                {formatCompactTokens(week.cachedInputTokens)} ({formatPercent(cacheRate)})
              </span>
            </div>
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">
                <span className="cxmu-legend-dot" data-series="output" />
                <span>{t('usage.chart.legendOutput')}</span>
              </span>
              <span className="cxmu-chart-tooltip-val">{formatCompactTokens(week.outputTokens)}</span>
            </div>
            <div className="cxmu-chart-tooltip-divider" />
            <div className="cxmu-chart-tooltip-row">
              <span className="cxmu-chart-tooltip-key">{t('usage.chart.turnsAndSessions')}</span>
              <span className="cxmu-chart-tooltip-val">
                {week.sessions} / {week.turns}
              </span>
            </div>
            {week.officialCost
              ? (
                <div className="cxmu-chart-tooltip-row">
                  <span className="cxmu-chart-tooltip-key">{t('usage.table.officialCost')}</span>
                  <span className="cxmu-chart-tooltip-val">{formatCostEstimateValue(week.officialCost)}</span>
                </div>
              )
              : null}
          </>
        )
        : null}
    </div>
  )
}

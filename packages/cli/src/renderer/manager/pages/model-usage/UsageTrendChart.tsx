import { useState } from 'react'
import type { UsageOverviewDayBucket } from '../../../../usage-overview-contracts.js'
import { managerCopy } from '../../../ui-copy.js'
import {
  formatCompactTokens,
  formatCostEstimateValue,
  formatExactTokens,
  formatPercent,
  formatShortDate,
} from './formatters.js'

const CHART_WIDTH = 980
const CHART_HEIGHT = 188
const PAD_LEFT = 46
const PAD_RIGHT = 12
const PAD_TOP = 14
const PAD_BOTTOM = 26
const PLOT_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM

function niceScaleMax(rawMax: number): number {
  if (rawMax <= 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(rawMax))
  const normalized = rawMax / magnitude
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
  const step = steps.find(candidate => normalized <= candidate) ?? 10
  return step * magnitude
}

export function UsageTrendChart({
  byDay,
  locale,
}: {
  readonly byDay: readonly UsageOverviewDayBucket[]
  readonly locale: string
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const hasUsage = byDay.some(bucket => bucket.totalTokens > 0)

  const maxTotal = niceScaleMax(byDay.reduce((max, b) => Math.max(max, b.totalTokens), 0))
  const ticks = [0, 0.5, 1]
  const count = Math.max(1, byDay.length)
  const slotWidth = PLOT_WIDTH / count
  const barWidth = Math.max(6, Math.min(34, slotWidth * 0.58))
  const labelEvery = count <= 8 ? 1 : count <= 16 ? 2 : Math.ceil(count / 8)

  const activeBucket = hoveredIndex !== null ? byDay[hoveredIndex] : undefined
  const activeUncached = activeBucket
    ? Math.max(0, activeBucket.inputTokens - activeBucket.cachedInputTokens)
    : 0
  const activeCacheRate = activeBucket && activeBucket.inputTokens > 0
    ? activeBucket.cachedInputTokens / activeBucket.inputTokens
    : 0
  const tooltipOnLeft = hoveredIndex !== null && hoveredIndex > count * 0.55

  return (
    <section className="cxf-section" aria-label={t('usage.chart.title')} data-usage-chart-section="true">
      <div className="cxmu-section-header">
        <h3 className="cxmu-section-title">{t('usage.chart.title')}</h3>
        <div className="cxmu-legend" aria-hidden="true">
          <span className="cxmu-legend-item">
            <span className="cxmu-legend-dot" data-series="input" />
            <span>{t('usage.chart.legendUncached')}</span>
          </span>
          <span className="cxmu-legend-item">
            <span className="cxmu-legend-dot" data-series="cached" />
            <span>{t('usage.chart.legendCached')}</span>
          </span>
          <span className="cxmu-legend-item">
            <span className="cxmu-legend-dot" data-series="output" />
            <span>{t('usage.chart.legendOutput')}</span>
          </span>
        </div>
      </div>

      <div className="cxf-form-grid">
        <div
          className="cxmu-chart-surface"
          onMouseLeave={() => setHoveredIndex(null)}
        >
          {!hasUsage
            ? <div className="cxmu-chart-empty" data-usage-chart-empty="true">{t('usage.chart.empty')}</div>
            : (
              <>
                <svg
                  className="cxmu-chart-svg"
                  viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                  role="img"
                  aria-label={t('usage.chart.title')}
                >
                  {ticks.map(fraction => {
                    const y = PAD_TOP + PLOT_HEIGHT * (1 - fraction)
                    const labelValue = Math.round(maxTotal * fraction)
                    return (
                      <g key={fraction}>
                        <line
                          className="cxmu-chart-gridline"
                          x1={PAD_LEFT}
                          x2={CHART_WIDTH - PAD_RIGHT}
                          y1={y}
                          y2={y}
                        />
                        <text
                          className="cxmu-chart-axis-text"
                          x={PAD_LEFT - 8}
                          y={y + 3.5}
                          textAnchor="end"
                        >
                          {fraction === 0 ? '0' : formatCompactTokens(labelValue)}
                        </text>
                      </g>
                    )
                  })}

                  {byDay.map((bucket, index) => {
                    const slotX = PAD_LEFT + index * slotWidth
                    const barX = slotX + (slotWidth - barWidth) / 2
                    const uncached = Math.max(0, bucket.inputTokens - bucket.cachedInputTokens)
                    const totalH = bucket.totalTokens > 0
                      ? Math.max(2, (bucket.totalTokens / maxTotal) * PLOT_HEIGHT)
                      : 0
                    const outputH = bucket.totalTokens > 0
                      ? (bucket.outputTokens / bucket.totalTokens) * totalH
                      : 0
                    const cachedH = bucket.totalTokens > 0
                      ? (bucket.cachedInputTokens / bucket.totalTokens) * totalH
                      : 0
                    const uncachedH = Math.max(0, totalH - outputH - cachedH)

                    const baseY = PAD_TOP + PLOT_HEIGHT
                    const outputY = baseY - outputH
                    const cachedY = outputY - cachedH
                    const uncachedY = cachedY - uncachedH
                    const showLabel = index === 0 || index === count - 1 || index % labelEvery === 0
                    const active = hoveredIndex === index

                    return (
                      <g
                        key={bucket.date}
                        className="cxmu-chart-bar-group"
                        data-active={active ? 'true' : undefined}
                        data-usage-day-bar={bucket.date}
                        tabIndex={0}
                        aria-label={`${bucket.date}: ${formatExactTokens(bucket.totalTokens, locale)}`}
                        onMouseEnter={() => setHoveredIndex(index)}
                        onFocus={() => setHoveredIndex(index)}
                        onBlur={() => setHoveredIndex(prev => (prev === index ? null : prev))}
                      >
                        <rect
                          className="cxmu-chart-bar-bg"
                          x={slotX + 1}
                          y={PAD_TOP}
                          width={Math.max(4, slotWidth - 2)}
                          height={PLOT_HEIGHT}
                          rx={4}
                          fill="transparent"
                        />
                        {outputH > 0
                          ? (
                            <rect
                              className="cxmu-chart-seg-output"
                              x={barX}
                              y={outputY}
                              width={barWidth}
                              height={outputH}
                              rx={cachedH === 0 && uncachedH === 0 ? 3 : 0}
                            />
                          )
                          : null}
                        {cachedH > 0
                          ? (
                            <rect
                              className="cxmu-chart-seg-cached"
                              x={barX}
                              y={cachedY}
                              width={barWidth}
                              height={cachedH}
                              rx={uncachedH === 0 ? 3 : 0}
                            />
                          )
                          : null}
                        {uncachedH > 0
                          ? (
                            <rect
                              className="cxmu-chart-seg-input"
                              x={barX}
                              y={uncachedY}
                              width={barWidth}
                              height={uncachedH}
                              rx={3}
                            />
                          )
                          : null}
                        <rect
                          className="cxmu-chart-bar-hit"
                          x={slotX}
                          y={PAD_TOP}
                          width={slotWidth}
                          height={PLOT_HEIGHT}
                        />
                        {showLabel
                          ? (
                            <text
                              className="cxmu-chart-axis-text"
                              x={slotX + slotWidth / 2}
                              y={CHART_HEIGHT - 6}
                              textAnchor="middle"
                            >
                              {formatShortDate(bucket.date)}
                            </text>
                          )
                          : null}
                      </g>
                    )
                  })}
                </svg>

                {activeBucket
                  ? (
                    <div
                      className="cxmu-chart-tooltip"
                      role="tooltip"
                      data-usage-chart-tooltip="true"
                      style={tooltipOnLeft ? { left: 16 } : { right: 16 }}
                    >
                      <div className="cxmu-chart-tooltip-date">{activeBucket.date}</div>
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">{t('usage.chart.total')}</span>
                        <span className="cxmu-chart-tooltip-val">
                          {formatExactTokens(activeBucket.totalTokens, locale)}
                        </span>
                      </div>
                      <div className="cxmu-chart-tooltip-divider" />
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">
                          <span className="cxmu-legend-dot" data-series="input" />
                          <span>{t('usage.chart.legendUncached')}</span>
                        </span>
                        <span className="cxmu-chart-tooltip-val">{formatCompactTokens(activeUncached)}</span>
                      </div>
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">
                          <span className="cxmu-legend-dot" data-series="cached" />
                          <span>{t('usage.chart.legendCached')}</span>
                        </span>
                        <span className="cxmu-chart-tooltip-val">
                          {formatCompactTokens(activeBucket.cachedInputTokens)} ({formatPercent(activeCacheRate)})
                        </span>
                      </div>
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">
                          <span className="cxmu-legend-dot" data-series="output" />
                          <span>{t('usage.chart.legendOutput')}</span>
                        </span>
                        <span className="cxmu-chart-tooltip-val">
                          {formatCompactTokens(activeBucket.outputTokens)}
                        </span>
                      </div>
                      <div className="cxmu-chart-tooltip-divider" />
                      <div className="cxmu-chart-tooltip-row">
                        <span className="cxmu-chart-tooltip-key">{t('usage.chart.turnsAndSessions')}</span>
                        <span className="cxmu-chart-tooltip-val">
                          {activeBucket.sessions} / {activeBucket.turns}
                        </span>
                      </div>
                      {activeBucket.officialCost || activeBucket.platformCost
                        ? (
                          <>
                            <div className="cxmu-chart-tooltip-divider" />
                            {activeBucket.officialCost
                              ? (
                                <div className="cxmu-chart-tooltip-row">
                                  <span className="cxmu-chart-tooltip-key">{t('usage.table.officialCost')}</span>
                                  <span className="cxmu-chart-tooltip-val">
                                    {formatCostEstimateValue(activeBucket.officialCost)}
                                  </span>
                                </div>
                              )
                              : null}
                            {activeBucket.platformCost
                              ? (
                                <div className="cxmu-chart-tooltip-row">
                                  <span className="cxmu-chart-tooltip-key">{t('usage.table.platformCost')}</span>
                                  <span className="cxmu-chart-tooltip-val">
                                    {formatCostEstimateValue(activeBucket.platformCost)}
                                  </span>
                                </div>
                              )
                              : null}
                          </>
                        )
                        : null}
                    </div>
                  )
                  : null}
              </>
            )}
        </div>
      </div>
    </section>
  )
}

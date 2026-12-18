import { Button } from 'tdesign-react/es/button/index.js'
import type { UsageOverviewRange, UsageOverviewSummary } from '../../../../usage-overview-contracts.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import type { ActivityCalendarModel } from './activity-calendar.js'
import {
  formatCompactTokens,
  formatCostEstimateValue,
  formatExactTokens,
  formatPercent,
  formatShortDate,
} from './formatters.js'
import { UsageActivityHeatmap } from './UsageActivityHeatmap.js'
import { usageCopy, type UsageCopyKey } from './usage-copy.js'

export function UsageKpiStrip({
  summary,
  calendar,
  costCardTooltip,
  locale,
}: {
  readonly summary: UsageOverviewSummary
  readonly calendar: ActivityCalendarModel
  readonly costCardTooltip: string | undefined
  readonly locale: string
}) {
  const t = (key: UsageCopyKey) => usageCopy(locale, key)
  const outputShare = summary.totalTokens > 0 ? summary.outputTokens / summary.totalTokens : 0

  return (
    <div className="cxmu-kpi-grid" data-usage-kpi-strip="true">
      <div className="cxmu-kpi-card" data-usage-kpi="total">
        <span className="cxmu-kpi-label">{t('usage.kpi.totalTokens')}</span>
        <span className="cxmu-kpi-value" title={`${formatExactTokens(summary.totalTokens, locale)} tokens`}>
          {formatCompactTokens(summary.totalTokens)}
        </span>
        <span className="cxmu-kpi-sub">
          <span>
            {t('usage.kpi.avgPerTurn')} {formatCompactTokens(summary.avgTokensPerTurn)}
          </span>
          {calendar.metrics.peakDay
            ? (
              <span
                title={`${calendar.metrics.peakDay.date}: ${
                  formatExactTokens(calendar.metrics.peakDay.totalTokens, locale)
                } tokens`}
                data-usage-kpi-peak="true"
              >
                · {t('usage.kpi.peakDay')} {formatCompactTokens(calendar.metrics.peakDay.totalTokens)} (
                {formatShortDate(calendar.metrics.peakDay.date)})
              </span>
            )
            : null}
        </span>
      </div>

      <div className="cxmu-kpi-card" data-usage-kpi="input">
        <span className="cxmu-kpi-label">{t('usage.kpi.inputAndCache')}</span>
        <span className="cxmu-kpi-value" title={`${formatExactTokens(summary.inputTokens, locale)} tokens`}>
          {formatCompactTokens(summary.inputTokens)}
        </span>
        <span
          className="cxmu-kpi-sub"
          title={`${formatExactTokens(summary.cachedInputTokens, locale)} tokens`}
        >
          <span className="cxmu-kpi-pill">
            {t('usage.kpi.cacheHit')} {formatPercent(summary.cacheHitRate)}
          </span>
        </span>
      </div>

      <div className="cxmu-kpi-card" data-usage-kpi="output">
        <span className="cxmu-kpi-label">{t('usage.kpi.outputTokens')}</span>
        <span className="cxmu-kpi-value" title={`${formatExactTokens(summary.outputTokens, locale)} tokens`}>
          {formatCompactTokens(summary.outputTokens)}
        </span>
        <span
          className="cxmu-kpi-sub"
          title={summary.reasoningTokens > 0
            ? `${formatExactTokens(summary.reasoningTokens, locale)} tokens`
            : undefined}
        >
          {summary.reasoningTokens > 0
            ? (
              <span>
                {t('usage.kpi.reasoning')} {formatCompactTokens(summary.reasoningTokens)}
              </span>
            )
            : <span>{formatPercent(outputShare)} {t('usage.kpi.outputShare')}</span>}
        </span>
      </div>

      <div className="cxmu-kpi-card" data-usage-kpi="cost" title={costCardTooltip}>
        <span className="cxmu-kpi-label">{t('usage.kpi.estimatedCost')}</span>
        <span className="cxmu-kpi-value" data-usage-kpi-cost-value="true">
          {summary.officialCost
            ? formatCostEstimateValue(summary.officialCost)
            : summary.platformCost
            ? formatCostEstimateValue(summary.platformCost)
            : '—'}
        </span>
        <span className="cxmu-kpi-sub">
          {summary.officialCost && summary.platformCost
            ? (
              <span className="cxmu-kpi-pill cxmu-kpi-pill--platform">
                {t('usage.kpi.platformShort')} {formatCostEstimateValue(summary.platformCost)}
              </span>
            )
            : summary.officialCost
            ? (
              <span>
                {summary.officialCost.coverage === 'partial'
                  ? t('usage.kpi.partialPricing')
                  : t('usage.kpi.officialRateNote')}
              </span>
            )
            : summary.platformCost
            ? (
              <>
                <span className="cxmu-kpi-pill cxmu-kpi-pill--platform">
                  {t('usage.kpi.platformShort')}
                </span>
                <span>{t('usage.kpi.officialShort')} —</span>
              </>
            )
            : <span>{t('usage.kpi.noPricing')}</span>}
        </span>
      </div>

      <div className="cxmu-kpi-card" data-usage-kpi="activity">
        <span className="cxmu-kpi-label">{t('usage.kpi.activity')}</span>
        <span className="cxmu-kpi-value">
          {formatExactTokens(summary.sessionCount, locale)}
          <span className="cxmu-kpi-unit">{t('usage.kpi.sessions')}</span>
        </span>
        <span className="cxmu-kpi-sub">
          <span>
            {formatExactTokens(summary.turnCount, locale)} {t('usage.kpi.turns')}
          </span>
          {summary.toolCallCount > 0
            ? (
              <span>
                · {formatCompactTokens(summary.toolCallCount)} {t('usage.kpi.tools')}
              </span>
            )
            : null}
        </span>
      </div>

      <div className="cxmu-kpi-card" data-usage-kpi="streak">
        <span className="cxmu-kpi-label">{t('usage.kpi.streak')}</span>
        <span className="cxmu-kpi-value" data-usage-kpi-longest-streak="true">
          {calendar.metrics.longestStreak}
          <span className="cxmu-kpi-unit">
            {t('usage.kpi.daysUnit')} ({t('usage.kpi.longestStreak')})
          </span>
        </span>
        <span className="cxmu-kpi-sub">
          <span className="cxmu-kpi-pill cxmu-kpi-pill--streak" data-usage-kpi-current-streak="true">
            {t('usage.kpi.currentStreak')} {calendar.metrics.currentStreak} {t('usage.kpi.daysUnit')}
          </span>
          <span>
            {t('usage.kpi.activeDays')} {calendar.metrics.activeDays} {t('usage.kpi.daysUnit')}
          </span>
        </span>
      </div>
    </div>
  )
}

export function UsageFilterPill({
  prefix,
  value,
  title,
  removeLabel,
  dataAttr,
  onRemove,
}: {
  readonly prefix: string
  readonly value: string
  readonly title?: string
  readonly removeLabel: string
  readonly dataAttr: Readonly<Record<string, string>>
  readonly onRemove: () => void
}) {
  return (
    <span className="cxmu-filter-pill" title={title ?? value} {...dataAttr}>
      <span className="cxmu-filter-pill-prefix">{prefix}</span>
      <span className="cxmu-filter-pill-value">{value}</span>
      <Button
        size="small"
        shape="circle"
        variant="text"
        theme="default"
        className="cxmu-filter-pill-dismiss"
        aria-label={`${removeLabel}: ${prefix} ${value}`}
        icon={<HostIcon token="close" size={12} />}
        onClick={onRemove}
      />
    </span>
  )
}

export function UsageColdSkeleton({
  calendar,
  range,
  locale,
}: {
  readonly calendar: ActivityCalendarModel
  readonly range: UsageOverviewRange
  readonly locale: string
}) {
  return (
    <div className="cxmu-skeleton-stack" data-usage-skeleton="true" aria-busy="true">
      <div className="cxmu-kpi-grid">
        {Array.from(
          { length: 6 },
          (_, idx) => (
            <div key={idx} className="cxmu-kpi-card cxmu-kpi-card--skeleton" aria-hidden="true">
              <span className="cxmu-skeleton-line cxmu-skeleton-line--label" />
              <span className="cxmu-skeleton-line cxmu-skeleton-line--value" />
              <span className="cxmu-skeleton-line cxmu-skeleton-line--sub" />
            </div>
          ),
        )}
      </div>

      <UsageActivityHeatmap calendar={calendar} range={range} locale={locale} skeleton />

      <div className="cxf-form-grid cxmu-skeleton-table-card" aria-hidden="true">
        {Array.from({ length: 4 }, (_, idx) => (
          <div key={idx} className="cxmu-skeleton-table-row">
            <span className="cxmu-skeleton-line cxmu-skeleton-line--wide" />
            <span className="cxmu-skeleton-line cxmu-skeleton-line--short" />
            <span className="cxmu-skeleton-line cxmu-skeleton-line--short" />
          </div>
        ))}
      </div>
    </div>
  )
}

import type {
  UsageOverviewModelRow,
  UsageOverviewProjectRow,
  UsageOverviewProviderRow,
  UsageOverviewSessionRow,
} from '../../../../usage-overview-contracts.js'
import { managerCopy } from '../../../ui-copy.js'
import {
  formatCompactTokens,
  formatDisplayModelName,
  formatExactTokens,
  formatPercent,
  formatRelativeActivity,
} from './formatters.js'

export type UsageDimensionTab = 'model' | 'provider' | 'project' | 'sessions'

const DIMENSION_TABS: readonly {
  readonly id: UsageDimensionTab
  readonly copyKey: Parameters<typeof managerCopy>[1]
}[] = [
  { id: 'model', copyKey: 'usage.dimension.model' },
  { id: 'provider', copyKey: 'usage.dimension.provider' },
  { id: 'project', copyKey: 'usage.dimension.project' },
  { id: 'sessions', copyKey: 'usage.dimension.sessions' },
]

export function UsageBreakdownTable({
  dimension,
  onDimensionChange,
  byModel,
  byProvider,
  byProject,
  topSessions,
  activeModel,
  activeProviderId,
  onToggleModel,
  onToggleProvider,
  onOpenSession,
  canOpenSession,
  locale,
}: {
  readonly dimension: UsageDimensionTab
  readonly onDimensionChange: (next: UsageDimensionTab) => void
  readonly byModel: readonly UsageOverviewModelRow[]
  readonly byProvider: readonly UsageOverviewProviderRow[]
  readonly byProject: readonly UsageOverviewProjectRow[]
  readonly topSessions: readonly UsageOverviewSessionRow[]
  readonly activeModel: string | undefined
  readonly activeProviderId: string | undefined
  readonly onToggleModel: (model: string) => void
  readonly onToggleProvider: (providerId: string) => void
  readonly onOpenSession?: (session: UsageOverviewSessionRow) => void
  readonly canOpenSession: boolean
  readonly locale: string
}) {
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)

  return (
    <section className="cxf-section" aria-label={t('usage.dimension.label')} data-usage-breakdown-section="true">
      <div className="cxmu-section-header">
        <div className="cxmu-segmented" role="tablist" aria-label={t('usage.dimension.label')}>
          {DIMENSION_TABS.map(tab => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              className="cxmu-segment-btn"
              aria-selected={dimension === tab.id}
              data-usage-dimension={tab.id}
              onClick={() => onDimensionChange(tab.id)}
            >
              {t(tab.copyKey)}
            </button>
          ))}
        </div>
        {(dimension === 'model' || dimension === 'provider')
          ? <span className="cxmu-cell-meta">{t('usage.table.filterHint')}</span>
          : dimension === 'sessions' && canOpenSession
          ? <span className="cxmu-cell-meta">{t('usage.table.openSessionHint')}</span>
          : null}
      </div>

      <div className="cxf-form-grid">
        <div className="cxmu-table-wrap">
          {dimension === 'sessions'
            ? (
              <table className="cxmu-table" data-usage-table="sessions">
                <thead>
                  <tr>
                    <th>{t('usage.table.session')}</th>
                    <th className="cxmu-col-num">{t('usage.table.input')}</th>
                    <th className="cxmu-col-num">{t('usage.table.output')}</th>
                    <th className="cxmu-col-num">{t('usage.table.total')}</th>
                    <th className="cxmu-col-num">{t('usage.table.turns')}</th>
                    <th className="cxmu-col-num">{t('usage.table.updated')}</th>
                  </tr>
                </thead>
                <tbody>
                  {topSessions.map(row => {
                    const interactive = canOpenSession && onOpenSession !== undefined
                    const displayModel = formatDisplayModelName(row.model)
                    const metaParts = [
                      displayModel.name,
                      row.providerLabel,
                      row.project || undefined,
                    ].filter(Boolean)
                    return (
                      <tr
                        key={`${row.providerId}:${row.sessionId}`}
                        className={interactive ? 'cxmu-row-interactive' : undefined}
                        data-usage-session-row={row.sessionId}
                        tabIndex={interactive ? 0 : undefined}
                        onClick={interactive ? () => onOpenSession(row) : undefined}
                        onKeyDown={interactive
                          ? event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              onOpenSession(row)
                            }
                          }
                          : undefined}
                      >
                        <td>
                          <div className="cxmu-cell-primary">
                            <span className="cxmu-cell-title" title={row.title}>{row.title}</span>
                            <span className="cxmu-cell-meta" title={metaParts.join(' · ')}>
                              {metaParts.join(' · ')}
                            </span>
                          </div>
                        </td>
                        <td className="cxmu-col-num" title={formatExactTokens(row.inputTokens, locale)}>
                          {formatCompactTokens(row.inputTokens)}
                        </td>
                        <td className="cxmu-col-num" title={formatExactTokens(row.outputTokens, locale)}>
                          {formatCompactTokens(row.outputTokens)}
                        </td>
                        <td
                          className="cxmu-col-num cxmu-col-total"
                          title={formatExactTokens(row.totalTokens, locale)}
                        >
                          {formatCompactTokens(row.totalTokens)}
                        </td>
                        <td className="cxmu-col-num cxmu-col-muted">{row.turns}</td>
                        <td className="cxmu-col-num cxmu-col-muted" title={row.updatedAt}>
                          {formatRelativeActivity(row.updatedAt, locale)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )
            : (
              <table className="cxmu-table" data-usage-table={dimension}>
                <thead>
                  <tr>
                    <th>{t('usage.table.name')}</th>
                    <th>{t('usage.table.share')}</th>
                    <th className="cxmu-col-num">{t('usage.table.input')}</th>
                    <th className="cxmu-col-num">{t('usage.table.cacheRate')}</th>
                    <th className="cxmu-col-num">{t('usage.table.output')}</th>
                    <th className="cxmu-col-num">{t('usage.table.total')}</th>
                    <th className="cxmu-col-num">{t('usage.table.turns')}</th>
                  </tr>
                </thead>
                <tbody>
                  {dimension === 'model'
                    ? byModel.map(row => {
                      const selected = activeModel === row.model
                      const display = formatDisplayModelName(row.model)
                      const subtitleParts = [
                        ...row.providerIds,
                        ...(display.qualifier && !row.providerIds.includes(display.qualifier)
                          ? [display.qualifier]
                          : []),
                      ]
                      return (
                        <tr
                          key={row.model}
                          className="cxmu-row-interactive"
                          data-usage-model-row={row.model}
                          data-selected={selected ? 'true' : undefined}
                          tabIndex={0}
                          onClick={() => onToggleModel(row.model)}
                          onKeyDown={event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              onToggleModel(row.model)
                            }
                          }}
                        >
                          <td>
                            <div className="cxmu-cell-primary">
                              <span className="cxmu-cell-title" title={row.model}>{display.name}</span>
                              <span className="cxmu-cell-meta" title={row.model}>
                                {subtitleParts.join(' · ')}
                              </span>
                            </div>
                          </td>
                          <td>
                            <ShareBar share={row.share} />
                          </td>
                          <td className="cxmu-col-num" title={formatExactTokens(row.inputTokens, locale)}>
                            {formatCompactTokens(row.inputTokens)}
                          </td>
                          <td className="cxmu-col-num cxmu-col-muted">{formatPercent(row.cacheHitRate)}</td>
                          <td className="cxmu-col-num" title={formatExactTokens(row.outputTokens, locale)}>
                            {formatCompactTokens(row.outputTokens)}
                          </td>
                          <td
                            className="cxmu-col-num cxmu-col-total"
                            title={formatExactTokens(row.totalTokens, locale)}
                          >
                            {formatCompactTokens(row.totalTokens)}
                          </td>
                          <td className="cxmu-col-num cxmu-col-muted">{row.turns}</td>
                        </tr>
                      )
                    })
                    : dimension === 'provider'
                    ? byProvider.map(row => {
                      const selected = activeProviderId === row.providerId
                      return (
                        <tr
                          key={row.providerId}
                          className="cxmu-row-interactive"
                          data-usage-provider-row={row.providerId}
                          data-selected={selected ? 'true' : undefined}
                          tabIndex={0}
                          onClick={() => onToggleProvider(row.providerId)}
                          onKeyDown={event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              onToggleProvider(row.providerId)
                            }
                          }}
                        >
                          <td>
                            <div className="cxmu-cell-primary">
                              <span className="cxmu-cell-title" title={row.label}>{row.label}</span>
                              {row.label !== row.providerId
                                ? <span className="cxmu-cell-meta">{row.providerId}</span>
                                : null}
                            </div>
                          </td>
                          <td>
                            <ShareBar share={row.share} />
                          </td>
                          <td className="cxmu-col-num" title={formatExactTokens(row.inputTokens, locale)}>
                            {formatCompactTokens(row.inputTokens)}
                          </td>
                          <td className="cxmu-col-num cxmu-col-muted">{formatPercent(row.cacheHitRate)}</td>
                          <td className="cxmu-col-num" title={formatExactTokens(row.outputTokens, locale)}>
                            {formatCompactTokens(row.outputTokens)}
                          </td>
                          <td
                            className="cxmu-col-num cxmu-col-total"
                            title={formatExactTokens(row.totalTokens, locale)}
                          >
                            {formatCompactTokens(row.totalTokens)}
                          </td>
                          <td className="cxmu-col-num cxmu-col-muted">{row.turns}</td>
                        </tr>
                      )
                    })
                    : byProject.map((row, idx) => {
                      const title = row.project || t('usage.table.unassignedProject')
                      const subtitle = row.cwd && row.cwd !== '/' ? row.cwd : undefined
                      return (
                        <tr key={`${row.cwd}:${row.project}:${idx}`} data-usage-project-row={title}>
                          <td>
                            <div className="cxmu-cell-primary">
                              <span className="cxmu-cell-title" title={title}>{title}</span>
                              {subtitle ? <span className="cxmu-cell-meta" title={subtitle}>{subtitle}</span> : null}
                            </div>
                          </td>
                          <td>
                            <ShareBar share={row.share} />
                          </td>
                          <td className="cxmu-col-num" title={formatExactTokens(row.inputTokens, locale)}>
                            {formatCompactTokens(row.inputTokens)}
                          </td>
                          <td className="cxmu-col-num cxmu-col-muted">{formatPercent(row.cacheHitRate)}</td>
                          <td className="cxmu-col-num" title={formatExactTokens(row.outputTokens, locale)}>
                            {formatCompactTokens(row.outputTokens)}
                          </td>
                          <td
                            className="cxmu-col-num cxmu-col-total"
                            title={formatExactTokens(row.totalTokens, locale)}
                          >
                            {formatCompactTokens(row.totalTokens)}
                          </td>
                          <td className="cxmu-col-num cxmu-col-muted">{row.turns}</td>
                        </tr>
                      )
                    })}
                </tbody>
              </table>
            )}
        </div>
      </div>
    </section>
  )
}

function ShareBar({ share }: { readonly share: number }) {
  const widthPct = Math.max(share > 0 ? 2 : 0, Math.min(100, share * 100))
  return (
    <div className="cxmu-share-cell">
      <div className="cxmu-share-bar" aria-hidden="true">
        <div className="cxmu-share-bar-fill" style={{ width: `${widthPct.toFixed(1)}%` }} />
      </div>
      <span className="cxmu-share-pct">{formatPercent(share)}</span>
    </div>
  )
}

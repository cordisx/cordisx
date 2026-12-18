import { Fragment, useCallback, useMemo, useState } from 'react'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type {
  UsageCostEstimate,
  UsageOverviewModelRow,
  UsageOverviewProjectRow,
  UsageOverviewProviderRow,
  UsageOverviewSessionRow,
} from '../../../../usage-overview-contracts.js'
import { usageCopy, type UsageCopyKey } from './usage-copy.js'
import {
  formatCompactTokens,
  formatCostEstimateValue,
  formatCostTooltip,
  formatDisplayModelName,
  formatExactTokens,
  formatPercent,
  formatRelativeActivity,
  groupModelsByCanonicalName,
} from './formatters.js'

export type UsageDimensionTab = 'model' | 'provider' | 'project' | 'sessions'

const DIMENSION_TABS: readonly {
  readonly id: UsageDimensionTab
  readonly copyKey: UsageCopyKey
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
  showPlatformCost,
  showDeviceBadge = false,
  activeModels,
  activeProviderIds,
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
  readonly showPlatformCost: boolean
  readonly showDeviceBadge?: boolean
  readonly activeModels: readonly string[]
  readonly activeProviderIds: readonly string[]
  readonly onToggleModel: (model: string) => void
  readonly onToggleProvider: (providerId: string) => void
  readonly onOpenSession?: (session: UsageOverviewSessionRow) => void
  readonly canOpenSession: boolean
  readonly locale: string
}) {
  const t = useCallback((key: UsageCopyKey) => usageCopy(locale, key), [locale])
  const [mergeModels, setMergeModels] = useState(true)
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const activeModelSet = useMemo(() => new Set(activeModels), [activeModels])
  const activeProviderSet = useMemo(() => new Set(activeProviderIds), [activeProviderIds])

  const mergedModels = useMemo(() => groupModelsByCanonicalName(byModel), [byModel])
  const hasMergeableModels = useMemo(
    () => mergedModels.some(group => group.children.length > 1),
    [mergedModels],
  )

  const toggleGroup = useCallback((groupKey: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev)
      if (next.has(groupKey)) next.delete(groupKey)
      else next.add(groupKey)
      return next
    })
  }, [])

  const hintText = dimension === 'model'
    ? (mergeModels && hasMergeableModels ? t('usage.table.mergeHint') : t('usage.table.filterHint'))
    : dimension === 'provider'
    ? t('usage.table.filterHint')
    : dimension === 'sessions' && canOpenSession
    ? t('usage.table.openSessionHint')
    : undefined

  return (
    <section className="cxf-section" aria-label={t('usage.dimension.label')} data-usage-breakdown-section="true">
      <div className="cxmu-section-header">
        <RadioGroup
          className="cxf-segmented"
          theme="button"
          variant="primary-filled"
          aria-label={t('usage.dimension.label')}
          value={dimension}
          onChange={value => {
            if (value === 'model' || value === 'provider' || value === 'project' || value === 'sessions') {
              onDimensionChange(value)
            }
          }}
        >
          {DIMENSION_TABS.map(tab => (
            <Radio.Button key={tab.id} value={tab.id} data-usage-dimension={tab.id}>
              {t(tab.copyKey)}
            </Radio.Button>
          ))}
        </RadioGroup>

        <div className="cxmu-section-actions">
          {dimension === 'model'
            ? (
              <label className="cxmu-merge-control" data-usage-merge-models-control="true">
                <Switch
                  size="small"
                  aria-label={t('usage.table.mergeModels')}
                  data-usage-merge-models="true"
                  value={mergeModels}
                  onChange={value => setMergeModels(Boolean(value))}
                />
                <span>{t('usage.table.mergeModels')}</span>
              </label>
            )
            : null}
          {hintText ? <span className="cxmu-cell-meta">{hintText}</span> : null}
        </div>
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
                    <th className="cxmu-col-num">{t('usage.table.officialCost')}</th>
                    {showPlatformCost
                      ? <th className="cxmu-col-num">{t('usage.table.platformCost')}</th>
                      : null}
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
                        key={`${row.nodeId ?? 'local'}:${row.providerId}:${row.sessionId}`}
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
                            <div className="cxmu-cell-title-row">
                              <span className="cxmu-cell-title" title={row.title}>{row.title}</span>
                              {showDeviceBadge && row.nodeDisplayName
                                ? (
                                  <span
                                    className="cxmu-device-badge"
                                    title={row.nodeDisplayName}
                                    data-usage-session-node={row.nodeId ?? row.nodeDisplayName}
                                  >
                                    {row.nodeDisplayName}
                                  </span>
                                )
                                : null}
                            </div>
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
                        <CostCell
                          estimate={row.officialCost}
                          locale={locale}
                          kind="official"
                          modelName={displayModel.name}
                        />
                        {showPlatformCost
                          ? <CostCell estimate={row.platformCost} locale={locale} kind="platform" />
                          : null}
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
                    <th className="cxmu-col-num">{t('usage.table.officialCost')}</th>
                    {showPlatformCost
                      ? <th className="cxmu-col-num">{t('usage.table.platformCost')}</th>
                      : null}
                    <th className="cxmu-col-num">{t('usage.table.turns')}</th>
                  </tr>
                </thead>
                <tbody>
                  {dimension === 'model'
                    ? (mergeModels
                      ? mergedModels.map(group => {
                        if (group.children.length === 1) {
                          const row = group.children[0]!
                          return (
                            <FlatModelRow
                              key={row.model}
                              row={row}
                              selected={activeModelSet.has(row.model)}
                              showPlatformCost={showPlatformCost}
                              locale={locale}
                              onToggleModel={onToggleModel}
                            />
                          )
                        }
                        const expanded = expandedGroups.has(group.key)
                        const hasSelectedChild = group.children.some(child => activeModelSet.has(child.model))
                        const hasEfforts = group.efforts.length > 0
                        const countUnitKey: UsageCopyKey = hasEfforts
                          ? (group.providerIds.length > 1 ? 'usage.table.variantsUnit' : 'usage.table.effortsUnit')
                          : 'usage.table.sourcesUnit'
                        return (
                          <Fragment key={group.key}>
                            <tr
                              className="cxmu-row-interactive cxmu-row-merged"
                              data-usage-merged-model-row={group.canonicalModel}
                              data-expanded={expanded ? 'true' : undefined}
                              data-selected={hasSelectedChild ? 'true' : undefined}
                              aria-expanded={expanded}
                              tabIndex={0}
                              onClick={() => toggleGroup(group.key)}
                              onKeyDown={event => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  toggleGroup(group.key)
                                }
                              }}
                            >
                              <td>
                                <div className="cxmu-cell-primary">
                                  <div className="cxmu-cell-title-row">
                                    <span
                                      className="cxmu-expand-chevron"
                                      data-expanded={expanded ? 'true' : undefined}
                                      aria-label={expanded ? t('usage.table.collapseRow') : t('usage.table.expandRow')}
                                    >
                                      <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
                                        <path
                                          d="M4.25 2.75L7.75 6L4.25 9.25"
                                          fill="none"
                                          stroke="currentColor"
                                          strokeWidth="1.5"
                                          strokeLinecap="round"
                                          strokeLinejoin="round"
                                        />
                                      </svg>
                                    </span>
                                    <span className="cxmu-cell-title" title={group.canonicalModel}>
                                      {group.canonicalModel}
                                    </span>
                                    <span className="cxmu-source-badge">
                                      {group.children.length} {t(countUnitKey)}
                                    </span>
                                  </div>
                                  <div className="cxmu-provider-badges">
                                    {hasEfforts
                                      ? (
                                        <>
                                          {group.efforts.map(effort => (
                                            <span
                                              key={`effort:${effort}`}
                                              className="cxmu-effort-badge"
                                              data-effort={effort}
                                              data-usage-model-effort-badge={effort}
                                            >
                                              {effort}
                                            </span>
                                          ))}
                                          {group.hasDefaultEffort
                                            ? (
                                              <span
                                                className="cxmu-effort-badge"
                                                data-effort="default"
                                                data-usage-model-effort-badge="default"
                                              >
                                                {t('usage.table.effortDefault')}
                                              </span>
                                            )
                                            : null}
                                        </>
                                      )
                                      : null}
                                    {group.providerIds.map(pid => (
                                      <span key={pid} className="cxmu-provider-badge" title={pid}>
                                        {pid}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              </td>
                              <td>
                                <ShareBar share={group.share} />
                              </td>
                              <td className="cxmu-col-num" title={formatExactTokens(group.inputTokens, locale)}>
                                {formatCompactTokens(group.inputTokens)}
                              </td>
                              <td className="cxmu-col-num cxmu-col-muted">{formatPercent(group.cacheHitRate)}</td>
                              <td className="cxmu-col-num" title={formatExactTokens(group.outputTokens, locale)}>
                                {formatCompactTokens(group.outputTokens)}
                              </td>
                              <td
                                className="cxmu-col-num cxmu-col-total"
                                title={formatExactTokens(group.totalTokens, locale)}
                              >
                                {formatCompactTokens(group.totalTokens)}
                              </td>
                              <CostCell
                                estimate={group.officialCost}
                                locale={locale}
                                kind="official"
                                modelName={group.canonicalModel}
                              />
                              {showPlatformCost
                                ? <CostCell estimate={group.platformCost} locale={locale} kind="platform" />
                                : null}
                              <td className="cxmu-col-num cxmu-col-muted">{group.turns}</td>
                            </tr>
                            {expanded
                              ? group.childEntries.map(entry => {
                                const child = entry.row
                                const childSelected = activeModelSet.has(child.model)
                                const display = formatDisplayModelName(child.model)
                                const effortLabel = entry.effort
                                  ?? (hasEfforts ? t('usage.table.effortDefault') : undefined)
                                const sourceMeta = [
                                  display.qualifier,
                                  ...child.providerIds.filter(pid => pid !== display.qualifier),
                                ].filter(Boolean).join(' · ')
                                const subTitle = hasEfforts
                                  ? (sourceMeta || display.name)
                                  : (display.qualifier || child.providerIds.join(' · ') || child.model)
                                const subMeta = hasEfforts
                                  ? undefined
                                  : child.providerIds.filter(pid => pid !== subTitle).join(' · ')
                                return (
                                  <tr
                                    key={child.model}
                                    className="cxmu-row-interactive cxmu-subrow"
                                    data-usage-model-row={child.model}
                                    data-usage-model-subrow={child.model}
                                    data-usage-model-effort={entry.effort ?? (hasEfforts ? 'default' : undefined)}
                                    data-selected={childSelected ? 'true' : undefined}
                                    tabIndex={0}
                                    onClick={() => onToggleModel(child.model)}
                                    onKeyDown={event => {
                                      if (event.key === 'Enter' || event.key === ' ') {
                                        event.preventDefault()
                                        onToggleModel(child.model)
                                      }
                                    }}
                                  >
                                    <td>
                                      <div className="cxmu-cell-primary cxmu-cell-primary--sub">
                                        <div className="cxmu-cell-title-row">
                                          {effortLabel
                                            ? (
                                              <span
                                                className="cxmu-effort-badge"
                                                data-effort={entry.effort ?? 'default'}
                                              >
                                                {effortLabel}
                                              </span>
                                            )
                                            : null}
                                          <span className="cxmu-cell-sub-title" title={child.model}>
                                            {subTitle}
                                          </span>
                                        </div>
                                        {subMeta
                                          ? <span className="cxmu-cell-meta" title={child.model}>{subMeta}</span>
                                          : null}
                                      </div>
                                    </td>
                                    <td>
                                      <ShareBar share={child.share} />
                                    </td>
                                    <td className="cxmu-col-num" title={formatExactTokens(child.inputTokens, locale)}>
                                      {formatCompactTokens(child.inputTokens)}
                                    </td>
                                    <td className="cxmu-col-num cxmu-col-muted">
                                      {formatPercent(child.cacheHitRate)}
                                    </td>
                                    <td className="cxmu-col-num" title={formatExactTokens(child.outputTokens, locale)}>
                                      {formatCompactTokens(child.outputTokens)}
                                    </td>
                                    <td
                                      className="cxmu-col-num cxmu-col-total"
                                      title={formatExactTokens(child.totalTokens, locale)}
                                    >
                                      {formatCompactTokens(child.totalTokens)}
                                    </td>
                                    <CostCell
                                      estimate={child.officialCost}
                                      locale={locale}
                                      kind="official"
                                      modelName={display.name}
                                    />
                                    {showPlatformCost
                                      ? <CostCell estimate={child.platformCost} locale={locale} kind="platform" />
                                      : null}
                                    <td className="cxmu-col-num cxmu-col-muted">{child.turns}</td>
                                  </tr>
                                )
                              })
                              : null}
                          </Fragment>
                        )
                      })
                      : byModel.map(row => (
                        <FlatModelRow
                          key={row.model}
                          row={row}
                          selected={activeModelSet.has(row.model)}
                          showPlatformCost={showPlatformCost}
                          locale={locale}
                          onToggleModel={onToggleModel}
                        />
                      )))
                    : dimension === 'provider'
                    ? byProvider.map(row => {
                      const selected = activeProviderSet.has(row.providerId)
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
                          <CostCell estimate={row.officialCost} locale={locale} kind="official" />
                          {showPlatformCost
                            ? <CostCell estimate={row.platformCost} locale={locale} kind="platform" />
                            : null}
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
                          <CostCell estimate={row.officialCost} locale={locale} kind="official" />
                          {showPlatformCost
                            ? <CostCell estimate={row.platformCost} locale={locale} kind="platform" />
                            : null}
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

function FlatModelRow({
  row,
  selected,
  showPlatformCost,
  locale,
  onToggleModel,
}: {
  readonly row: UsageOverviewModelRow
  readonly selected: boolean
  readonly showPlatformCost: boolean
  readonly locale: string
  readonly onToggleModel: (model: string) => void
}) {
  const display = formatDisplayModelName(row.model)
  const subtitleParts = [
    ...row.providerIds,
    ...(display.qualifier && !row.providerIds.includes(display.qualifier)
      ? [display.qualifier]
      : []),
  ]
  return (
    <tr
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
      <td className="cxmu-col-num cxmu-col-total" title={formatExactTokens(row.totalTokens, locale)}>
        {formatCompactTokens(row.totalTokens)}
      </td>
      <CostCell estimate={row.officialCost} locale={locale} kind="official" modelName={display.name} />
      {showPlatformCost ? <CostCell estimate={row.platformCost} locale={locale} kind="platform" /> : null}
      <td className="cxmu-col-num cxmu-col-muted">{row.turns}</td>
    </tr>
  )
}

function CostCell({
  estimate,
  locale,
  kind,
  modelName,
}: {
  readonly estimate: UsageCostEstimate | null
  readonly locale: string
  readonly kind: 'official' | 'platform'
  readonly modelName?: string
}) {
  const className = estimate
    ? (kind === 'platform' ? 'cxmu-col-num cxmu-col-cost cxmu-col-cost--platform' : 'cxmu-col-num cxmu-col-cost')
    : 'cxmu-col-num cxmu-col-muted'
  return (
    <td
      className={className}
      title={formatCostTooltip(estimate, locale, kind, modelName)}
      data-usage-cost={kind}
    >
      {formatCostEstimateValue(estimate)}
    </td>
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

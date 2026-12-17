import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Tag } from 'tdesign-react/es/tag/index.js'
import {
  normalizeUsageFilterList,
  type UsageOverviewNodeStatus,
  type UsageOverviewQuery,
  type UsageOverviewRange,
  type UsageOverviewResponse,
  type UsageOverviewSessionRow,
} from '../../../usage-overview-contracts.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { HostThemeProjection } from '../../host-theme.js'
import type { ManagerSnapshot } from '../../manager.js'
import type { ManagerRouter } from '../model/routes.js'
import { usageCopy, type UsageCopyKey } from './model-usage/usage-copy.js'
import {
  buildModelOptionLabels,
  formatCompactTokens,
  formatCostEstimateValue,
  formatCostTooltip,
  formatDisplayModelName,
  formatExactTokens,
  formatPercent,
} from './model-usage/formatters.js'
import { UsageBreakdownTable, type UsageDimensionTab } from './model-usage/UsageBreakdownTable.js'
import { UsageTrendChart } from './model-usage/UsageTrendChart.js'

const RANGE_OPTIONS: readonly {
  readonly id: UsageOverviewRange
  readonly copyKey: UsageCopyKey
}[] = [
  { id: '24h', copyKey: 'usage.range.24h' },
  { id: '7d', copyKey: 'usage.range.7d' },
  { id: '30d', copyKey: 'usage.range.30d' },
  { id: 'all', copyKey: 'usage.range.all' },
]

export type LoadUsageOverviewFn = (
  query: UsageOverviewQuery,
  signal: AbortSignal,
) => Promise<UsageOverviewResponse>

async function defaultLoadUsageOverview(
  query: UsageOverviewQuery,
  signal: AbortSignal,
): Promise<UsageOverviewResponse> {
  const params = new URLSearchParams({
    range: query.range,
    tzOffsetMinutes: String(query.tzOffsetMinutes ?? new Date().getTimezoneOffset()),
  })
  for (const id of normalizeUsageFilterList(query.providerId, query.providerIds)) {
    params.append('providerId', id)
  }
  for (const m of normalizeUsageFilterList(query.model, query.models)) {
    params.append('model', m)
  }
  for (const n of normalizeUsageFilterList(undefined, query.nodeIds)) {
    params.append('nodeId', n)
  }
  if (query.refresh) params.set('refresh', '1')
  const response = await fetch(`/api/usage/overview?${params.toString()}`, {
    credentials: 'same-origin',
    signal,
  })
  if (!response.ok) {
    throw new Error(`HTTP_${response.status}`)
  }
  return await response.json() as UsageOverviewResponse
}

function normalizeSelectValues(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const next: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    next.push(item)
  }
  return next
}

function skippedNodeStatusCopyKey(status: UsageOverviewNodeStatus['status']): UsageCopyKey {
  if (status === 'unsupported') return 'usage.mesh.statusUnsupported'
  if (status === 'offline') return 'usage.mesh.statusOffline'
  return 'usage.mesh.statusError'
}

/** Multi-dimensional model and provider token usage overview inside Settings / Models. */
export function ModelUsagePage({
  snapshot,
  router,
  loadOverview = defaultLoadUsageOverview,
}: {
  readonly snapshot: ManagerSnapshot
  readonly router?: Pick<ManagerRouter, 'navigate'>
  readonly loadOverview?: LoadUsageOverviewFn
}) {
  const locale = snapshot.localization.locale
  const t = useCallback((key: UsageCopyKey) => usageCopy(locale, key), [locale])

  const [range, setRange] = useState<UsageOverviewRange>('7d')
  const [nodeIds, setNodeIds] = useState<readonly string[]>([])
  const [providerIds, setProviderIds] = useState<readonly string[]>([])
  const [models, setModels] = useState<readonly string[]>([])
  const [dimension, setDimension] = useState<UsageDimensionTab>('model')
  const [data, setData] = useState<UsageOverviewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const requestSeq = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const hasDataRef = useRef(false)

  useEffect(() => {
    const el = rootRef.current
    if (!el) return undefined
    const theme = new HostThemeProjection(document)
    const detach = theme.attach(el)
    return () => {
      detach()
      theme.dispose()
    }
  }, [])

  const fetchOverview = useCallback(async (forceRefresh = false) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++requestSeq.current
    if (!hasDataRef.current) setLoading(true)
    setError(false)
    try {
      const next = await loadOverview(
        {
          range,
          ...(providerIds.length > 0 ? { providerIds } : {}),
          ...(models.length > 0 ? { models } : {}),
          ...(nodeIds.length > 0 ? { nodeIds } : {}),
          ...(forceRefresh ? { refresh: true } : {}),
        },
        controller.signal,
      )
      if (seq !== requestSeq.current || controller.signal.aborted) return
      hasDataRef.current = true
      setData(next)
      setError(false)
    } catch {
      if (seq !== requestSeq.current || controller.signal.aborted) return
      if (!hasDataRef.current) setError(true)
    } finally {
      if (seq === requestSeq.current && !controller.signal.aborted) {
        setLoading(false)
      }
    }
  }, [loadOverview, models, nodeIds, providerIds, range])

  useEffect(() => {
    void fetchOverview(false)
    const revalidate = () => {
      if (document.visibilityState === 'hidden') return
      void fetchOverview(false)
    }
    window.addEventListener('focus', revalidate)
    document.addEventListener('visibilitychange', revalidate)
    return () => {
      window.removeEventListener('focus', revalidate)
      document.removeEventListener('visibilitychange', revalidate)
      abortRef.current?.abort()
    }
  }, [fetchOverview])

  const conversationsEntry = useMemo(
    () => snapshot.settingsNavigationItems?.find(item => item.owner === 'conversations' && !item.disabled),
    [snapshot.settingsNavigationItems],
  )

  const availableNodes = data?.availableFilters.nodes ?? []
  const availableProviders = data?.availableFilters.providers ?? []
  const availableModels = data?.availableFilters.models ?? []
  const selfNodeId = useMemo(
    () => availableNodes.find(node => node.isSelf)?.nodeId,
    [availableNodes],
  )

  const handleOpenSession = useCallback((session: UsageOverviewSessionRow) => {
    if (!router || !conversationsEntry) return
    const targetProviderId = session.nodeId && selfNodeId && session.nodeId !== selfNodeId
      ? `mesh:${session.nodeId}:${session.providerId}`
      : session.providerId
    router.navigate({
      kind: 'manager-content',
      id: conversationsEntry.id,
      reference: {
        id: 'web-chat-session',
        params: {
          providerId: targetProviderId,
          sessionId: session.sessionId,
        },
      },
    })
  }, [conversationsEntry, router, selfNodeId])

  const clearFilters = useCallback(() => {
    setNodeIds([])
    setProviderIds([])
    setModels([])
  }, [])

  const toggleModel = useCallback((clicked: string) => {
    setModels(prev => (prev.includes(clicked) ? prev.filter(item => item !== clicked) : [...prev, clicked]))
  }, [])

  const toggleProvider = useCallback((clicked: string) => {
    setProviderIds(prev => (prev.includes(clicked) ? prev.filter(item => item !== clicked) : [...prev, clicked]))
  }, [])

  const modelOptionLabels = useMemo(() => buildModelOptionLabels(availableModels), [availableModels])
  const showNodeSelect = availableNodes.length > 1 || nodeIds.length > 0
  const showProviderSelect = availableProviders.length > 1 || providerIds.length > 0
  const showModelSelect = availableModels.length > 1 || models.length > 0
  const hasActiveFilter = nodeIds.length > 0 || providerIds.length > 0 || models.length > 0

  const nodeSelectOptions = useMemo(
    () =>
      availableNodes.map(node => ({
        label: node.displayName,
        value: node.nodeId,
        title: node.displayName,
        content: (
          <span className="cxmu-node-option">
            <span
              className="cxmu-node-dot"
              data-online={node.online ? 'true' : 'false'}
              aria-hidden="true"
            />
            <span className="cxmu-node-option-name">{node.displayName}</span>
            {node.isSelf
              ? <span className="cxmu-node-option-tag">{t('usage.filter.nodeSelf')}</span>
              : !node.online
              ? <span className="cxmu-node-option-tag">{t('usage.filter.nodeOffline')}</span>
              : null}
          </span>
        ),
      })),
    [availableNodes, t],
  )

  const providerSelectOptions = useMemo(
    () => availableProviders.map(item => ({ label: item.label, value: item.id })),
    [availableProviders],
  )

  const modelSelectOptions = useMemo(
    () =>
      availableModels.map(item => ({
        label: modelOptionLabels.get(item) ?? item,
        value: item,
        title: item,
      })),
    [availableModels, modelOptionLabels],
  )

  const nodeLabelById = useMemo(
    () => new Map(availableNodes.map(node => [node.nodeId, node.displayName])),
    [availableNodes],
  )

  const providerLabelById = useMemo(
    () => new Map(availableProviders.map(item => [item.id, item.label])),
    [availableProviders],
  )

  const skippedNodes = useMemo(
    () => (data?.nodeStatuses ?? []).filter(entry => entry.status !== 'ok'),
    [data?.nodeStatuses],
  )

  const okNodeCount = useMemo(
    () => (data?.nodeStatuses ?? []).filter(entry => entry.status === 'ok').length,
    [data?.nodeStatuses],
  )

  const showDeviceBadge = availableNodes.length > 1
    && (okNodeCount > 1
      || nodeIds.some(id => id !== selfNodeId)
      || (data?.topSessions.some(row => row.nodeId && selfNodeId && row.nodeId !== selfNodeId) ?? false))

  const summary = data?.summary
  const isEmpty = !loading && !error && data !== null && summary !== undefined
    && summary.sessionCount === 0 && summary.totalTokens === 0
  const outputShare = summary && summary.totalTokens > 0 ? summary.outputTokens / summary.totalTokens : 0

  const showPlatformCost = useMemo(() => {
    if (!data) return false
    if (data.summary.platformCost !== null) return true
    return data.byModel.some(row => row.platformCost !== null)
      || data.byProvider.some(row => row.platformCost !== null)
      || data.byProject.some(row => row.platformCost !== null)
      || data.topSessions.some(row => row.platformCost !== null)
  }, [data])

  const costCardTooltip = useMemo(() => {
    if (!summary) return undefined
    const parts = [formatCostTooltip(summary.officialCost, locale, 'official')]
    if (summary.platformCost) {
      parts.push(formatCostTooltip(summary.platformCost, locale, 'platform'))
    }
    return parts.join('\n\n')
  }, [locale, summary])

  return (
    <div ref={rootRef} className="cxmu-page cxr-settings-column cxh-tdesign-root" data-model-usage-page="true">
      <div className="cxmu-toolbar">
        <RadioGroup
          className="cxf-segmented"
          theme="button"
          variant="primary-filled"
          aria-label={t('usage.range.label')}
          value={range}
          onChange={value => {
            if (value === '24h' || value === '7d' || value === '30d' || value === 'all') {
              setRange(value)
            }
          }}
        >
          {RANGE_OPTIONS.map(opt => (
            <Radio.Button key={opt.id} value={opt.id} data-usage-range={opt.id}>
              {t(opt.copyKey)}
            </Radio.Button>
          ))}
        </RadioGroup>

        <div className="cxmu-toolbar-controls cxf-control-seat">
          {showNodeSelect
            ? (
              <div className="cxmu-select-wrap cxmu-select-wrap--node" data-usage-node-filter="true">
                <Select
                  multiple
                  clearable
                  minCollapsedNum={1}
                  size="small"
                  className="cxmu-select-field"
                  aria-label={t('usage.filter.node')}
                  placeholder={t('usage.filter.nodeAll')}
                  value={[...nodeIds]}
                  options={nodeSelectOptions}
                  onChange={value => setNodeIds(normalizeSelectValues(value))}
                />
              </div>
            )
            : null}

          {showProviderSelect
            ? (
              <div className="cxmu-select-wrap" data-usage-provider-filter="true">
                <Select
                  multiple
                  clearable
                  minCollapsedNum={1}
                  size="small"
                  className="cxmu-select-field"
                  aria-label={t('usage.filter.provider')}
                  placeholder={t('usage.filter.providerAll')}
                  value={[...providerIds]}
                  options={providerSelectOptions}
                  onChange={value => setProviderIds(normalizeSelectValues(value))}
                />
              </div>
            )
            : null}

          {showModelSelect
            ? (
              <div className="cxmu-select-wrap cxmu-select-wrap--model" data-usage-model-filter="true">
                <Select
                  multiple
                  clearable
                  minCollapsedNum={1}
                  size="small"
                  className="cxmu-select-field"
                  aria-label={t('usage.filter.model')}
                  placeholder={t('usage.filter.modelAll')}
                  value={[...models]}
                  options={modelSelectOptions}
                  onChange={value => setModels(normalizeSelectValues(value))}
                />
              </div>
            )
            : null}

          {router
            ? (
              <IconButton
                icon="settings"
                label={t('usage.action.pricingRules')}
                data-usage-pricing-entry="true"
                onClick={() => router.navigate({ kind: 'model-usage-pricing' })}
              />
            )
            : null}
        </div>
      </div>

      {hasActiveFilter
        ? (
          <div className="cxmu-filter-chips" data-usage-filter-chips="true">
            {nodeIds.map(id => (
              <Tag
                key={`node:${id}`}
                size="small"
                theme="primary"
                variant="light-outline"
                closable
                data-usage-clear-node={id}
                onClose={() => setNodeIds(prev => prev.filter(item => item !== id))}
              >
                {t('usage.filter.node')}: {nodeLabelById.get(id) ?? id}
              </Tag>
            ))}
            {providerIds.map(id => (
              <Tag
                key={`provider:${id}`}
                size="small"
                theme="primary"
                variant="light-outline"
                closable
                data-usage-clear-provider={id}
                onClose={() => setProviderIds(prev => prev.filter(item => item !== id))}
              >
                {t('usage.filter.provider')}: {providerLabelById.get(id) ?? id}
              </Tag>
            ))}
            {models.map(item => (
              <span key={`model:${item}`} title={item} data-usage-clear-model={item}>
                <Tag
                  size="small"
                  theme="primary"
                  variant="light-outline"
                  closable
                  onClose={() => setModels(prev => prev.filter(m => m !== item))}
                >
                  {t('usage.filter.model')}: {modelOptionLabels.get(item) ?? formatDisplayModelName(item).name}
                </Tag>
              </span>
            ))}
            <Button
              size="small"
              variant="text"
              theme="default"
              data-usage-clear-all="true"
              onClick={clearFilters}
            >
              {t('usage.filter.clear')}
            </Button>
          </div>
        )
        : null}

      {skippedNodes.length > 0
        ? (
          <div className="cxmu-partial-notice" role="status" data-usage-partial-nodes-notice="true">
            <span className="cxmu-partial-notice-title">{t('usage.mesh.partialTitle')}</span>
            <span className="cxmu-partial-notice-list">
              {skippedNodes.map(entry => `${entry.displayName} (${t(skippedNodeStatusCopyKey(entry.status))})`).join(
                ' · ',
              )}
            </span>
          </div>
        )
        : null}

      {loading && data === null
        ? <LoadingState variant="panel" label={t('usage.loading')} data-usage-loading="true" />
        : error && data === null
        ? (
          <EmptyState
            icon="diagnostics"
            state="error"
            title={t('usage.error.title')}
            description={t('usage.error.description')}
            action={{
              label: t('usage.action.retry'),
              onClick: () => void fetchOverview(true),
            }}
          />
        )
        : isEmpty
        ? (
          <EmptyState
            family="model-services"
            icon="models-read"
            state="empty"
            title={t('usage.empty.title')}
            description={hasActiveFilter ? t('usage.empty.filtered') : t('usage.empty.description')}
            action={hasActiveFilter
              ? { label: t('usage.filter.clear'), onClick: clearFilters }
              : undefined}
          />
        )
        : data && summary
        ? (
          <>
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
            </div>

            <UsageTrendChart byDay={data.byDay} locale={locale} />

            <UsageBreakdownTable
              dimension={dimension}
              onDimensionChange={setDimension}
              byModel={data.byModel}
              byProvider={data.byProvider}
              byProject={data.byProject}
              topSessions={data.topSessions}
              showPlatformCost={showPlatformCost}
              showDeviceBadge={showDeviceBadge}
              activeModels={models}
              activeProviderIds={providerIds}
              onToggleModel={toggleModel}
              onToggleProvider={toggleProvider}
              onOpenSession={handleOpenSession}
              canOpenSession={Boolean(router && conversationsEntry)}
              locale={locale}
            />

            <p className="cxmu-footnote">
              {okNodeCount > 1 ? t('usage.footnote.multiNode') : t('usage.footnote')}
            </p>
          </>
        )
        : null}
    </div>
  )
}

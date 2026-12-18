import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import {
  normalizeUsageFilterList,
  type UsageOverviewDayBucket,
  type UsageOverviewFilterNode,
  type UsageOverviewNodeStatus,
  type UsageOverviewQuery,
  type UsageOverviewRange,
  type UsageOverviewResponse,
  type UsageOverviewSessionRow,
} from '../../../usage-overview-contracts.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { HostThemeProjection } from '../../host-theme.js'
import type { ManagerSnapshot } from '../../manager.js'
import type { ManagerRouter } from '../model/routes.js'
import { buildActivityCalendarModel } from './model-usage/activity-calendar.js'
import { buildModelOptionLabels, formatCostTooltip, formatDisplayModelName } from './model-usage/formatters.js'
import { buildUsageFilterCacheKey, runProgressiveUsageOverview } from './model-usage/progressive-loader.js'
import { UsageActivityHeatmap } from './model-usage/UsageActivityHeatmap.js'
import { UsageBreakdownTable, type UsageDimensionTab } from './model-usage/UsageBreakdownTable.js'
import { UsageColdSkeleton, UsageFilterPill, UsageKpiStrip } from './model-usage/UsageKpiStrip.js'
import { UsageTrendChart } from './model-usage/UsageTrendChart.js'
import { usageCopy, type UsageCopyKey } from './model-usage/usage-copy.js'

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
  for (const rt of normalizeUsageFilterList(query.runtime, query.runtimes)) {
    params.append('runtime', rt)
  }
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

interface NodeProgressState {
  readonly active: boolean
  readonly completed: number
  readonly total: number
}

/** Multi-dimensional model and provider token usage overview inside Settings / Models. */
export function ModelUsagePage({
  snapshot,
  router,
  loadOverview,
  progressive,
}: {
  readonly snapshot: ManagerSnapshot
  readonly router?: Pick<ManagerRouter, 'navigate'>
  readonly loadOverview?: LoadUsageOverviewFn
  /**
   * Enables progressive per-node fan-out + background 365-day activity hydration.
   * Defaults to `true` in production (when no single-shot `loadOverview` mock is injected).
   */
  readonly progressive?: boolean
}) {
  const locale = snapshot.localization.locale
  const t = useCallback((key: UsageCopyKey) => usageCopy(locale, key), [locale])
  const effectiveLoader = loadOverview ?? defaultLoadUsageOverview
  const useProgressive = progressive ?? loadOverview === undefined

  const [range, setRange] = useState<UsageOverviewRange>('7d')
  const [nodeIds, setNodeIds] = useState<readonly string[]>([])
  const [runtimes, setRuntimes] = useState<readonly string[]>([])
  const [providerIds, setProviderIds] = useState<readonly string[]>([])
  const [models, setModels] = useState<readonly string[]>([])
  const [dimension, setDimension] = useState<UsageDimensionTab>('model')
  const [data, setData] = useState<UsageOverviewResponse | null>(null)
  const [calendarByDay, setCalendarByDay] = useState<readonly UsageOverviewDayBucket[] | null>(null)
  const [calendarHydrating, setCalendarHydrating] = useState(false)
  const [calendarIndexingInProgress, setCalendarIndexingInProgress] = useState(false)
  const [loading, setLoading] = useState(true)
  const [nodeProgress, setNodeProgress] = useState<NodeProgressState>({ active: false, completed: 0, total: 0 })
  const [error, setError] = useState(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const requestSeq = useRef(0)
  const calendarSeq = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const calendarAbortRef = useRef<AbortController | null>(null)
  const hasDataRef = useRef(false)
  const knownNodesRef = useRef<readonly UsageOverviewFilterNode[]>([])
  const calendarCacheRef = useRef<Map<string, readonly UsageOverviewDayBucket[]>>(new Map())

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

  const filterKey = useMemo(
    () => buildUsageFilterCacheKey({ nodeIds, runtimes, providerIds, models }),
    [models, nodeIds, providerIds, runtimes],
  )

  const hydrateCalendar = useCallback(async (forceRefresh: boolean) => {
    if (!useProgressive) return
    if (!forceRefresh) {
      const cached = calendarCacheRef.current.get(filterKey)
      if (cached) {
        setCalendarByDay(cached)
        setCalendarHydrating(false)
        return
      }
    }
    calendarAbortRef.current?.abort()
    const controller = new AbortController()
    calendarAbortRef.current = controller
    const seq = ++calendarSeq.current
    setCalendarHydrating(true)
    try {
      const finalCalendar = await runProgressiveUsageOverview({
        query: {
          range: 'all',
          ...(runtimes.length > 0 ? { runtimes } : {}),
          ...(providerIds.length > 0 ? { providerIds } : {}),
          ...(models.length > 0 ? { models } : {}),
          ...(nodeIds.length > 0 ? { nodeIds } : {}),
          ...(forceRefresh ? { refresh: true } : {}),
        },
        knownNodes: knownNodesRef.current,
        loadNode: effectiveLoader,
        signal: controller.signal,
        onUpdate: update => {
          if (seq !== calendarSeq.current || controller.signal.aborted) return
          setCalendarByDay(update.data.byDay)
        },
      })
      if (seq !== calendarSeq.current || controller.signal.aborted) return
      const stillIndexing = Boolean(finalCalendar.coverage.indexingInProgress)
      setCalendarIndexingInProgress(stillIndexing)
      if (!stillIndexing) {
        calendarCacheRef.current.set(filterKey, finalCalendar.byDay)
      }
      setCalendarByDay(finalCalendar.byDay)
    } catch {
      // Background 365-day hydration never breaks active overview rendering.
    } finally {
      if (seq === calendarSeq.current && !controller.signal.aborted) {
        setCalendarHydrating(false)
      }
    }
  }, [effectiveLoader, filterKey, models, nodeIds, providerIds, runtimes, useProgressive])

  const fetchOverview = useCallback(async (forceRefresh = false) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++requestSeq.current
    const isCold = !hasDataRef.current
    if (isCold) setLoading(true)
    setError(false)

    const query: UsageOverviewQuery = {
      range,
      ...(runtimes.length > 0 ? { runtimes } : {}),
      ...(providerIds.length > 0 ? { providerIds } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(nodeIds.length > 0 ? { nodeIds } : {}),
      ...(forceRefresh ? { refresh: true } : {}),
    }

    if (!useProgressive) {
      try {
        const next = await effectiveLoader(query, controller.signal)
        if (seq !== requestSeq.current || controller.signal.aborted) return
        hasDataRef.current = true
        if (next.availableFilters.nodes) knownNodesRef.current = next.availableFilters.nodes
        setData(next)
        setCalendarByDay(next.byDay)
        setError(false)
      } catch {
        if (seq !== requestSeq.current || controller.signal.aborted) return
        if (!hasDataRef.current) setError(true)
      } finally {
        if (seq === requestSeq.current && !controller.signal.aborted) {
          setLoading(false)
        }
      }
      return
    }

    // Progressive mode: show cached calendar for this filter key immediately if available.
    const cachedCal = !forceRefresh ? calendarCacheRef.current.get(filterKey) : undefined
    if (cachedCal) {
      setCalendarByDay(cachedCal)
    }

    let kickedCalendar = false
    setNodeProgress(prev => ({ active: true, completed: isCold ? 0 : prev.completed, total: prev.total }))

    try {
      const finalRes = await runProgressiveUsageOverview({
        query,
        knownNodes: knownNodesRef.current,
        loadNode: effectiveLoader,
        signal: controller.signal,
        onUpdate: update => {
          if (seq !== requestSeq.current || controller.signal.aborted) return
          hasDataRef.current = true
          if (update.data.availableFilters.nodes && update.data.availableFilters.nodes.length > 0) {
            knownNodesRef.current = update.data.availableFilters.nodes
          }
          setData(update.data)
          setLoading(false)
          setError(false)
          setNodeProgress({
            active: !update.done,
            completed: update.completedNodes,
            total: update.totalNodes,
          })
          if (range === 'all') {
            setCalendarByDay(update.data.byDay)
          } else if (!kickedCalendar) {
            kickedCalendar = true
            void hydrateCalendar(forceRefresh)
          }
        },
      })
      if (seq !== requestSeq.current || controller.signal.aborted) return
      if (range === 'all') {
        const stillIndexing = Boolean(finalRes.coverage.indexingInProgress)
        setCalendarIndexingInProgress(stillIndexing)
        if (!stillIndexing) {
          calendarCacheRef.current.set(filterKey, finalRes.byDay)
        }
        setCalendarByDay(finalRes.byDay)
        setCalendarHydrating(false)
      }
    } catch {
      if (seq !== requestSeq.current || controller.signal.aborted) return
      if (!hasDataRef.current) setError(true)
    } finally {
      if (seq === requestSeq.current && !controller.signal.aborted) {
        setLoading(false)
        setNodeProgress({ active: false, completed: 0, total: 0 })
      }
    }
  }, [effectiveLoader, filterKey, hydrateCalendar, models, nodeIds, providerIds, range, runtimes, useProgressive])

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
      calendarAbortRef.current?.abort()
    }
  }, [fetchOverview])

  const indexingInProgress = Boolean(data?.coverage.indexingInProgress || calendarIndexingInProgress)
  const sqliteFallbackSources = data?.coverage.sqliteFallbackSources ?? 0

  useEffect(() => {
    if (!indexingInProgress) return undefined
    const timer = window.setTimeout(() => {
      if (document.visibilityState === 'hidden') return
      if (data?.coverage.indexingInProgress) {
        calendarCacheRef.current.delete(filterKey)
        void fetchOverview(false)
      } else if (calendarIndexingInProgress) {
        calendarCacheRef.current.delete(filterKey)
        void hydrateCalendar(false)
      }
    }, 3_000)
    return () => window.clearTimeout(timer)
  }, [
    calendarIndexingInProgress,
    data?.coverage.indexingInProgress,
    fetchOverview,
    filterKey,
    hydrateCalendar,
    indexingInProgress,
  ])

  const conversationsEntry = useMemo(
    () => snapshot.settingsNavigationItems?.find(item => item.owner === 'conversations' && !item.disabled),
    [snapshot.settingsNavigationItems],
  )

  const availableNodes = data?.availableFilters.nodes ?? []
  const availableRuntimes = data?.availableFilters.runtimes ?? []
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
    setRuntimes([])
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
  const showRuntimeSelect = availableRuntimes.length > 1 || runtimes.length > 0
  const showProviderSelect = availableProviders.length > 1 || providerIds.length > 0
  const showModelSelect = availableModels.length > 1 || models.length > 0
  const hasActiveFilter = nodeIds.length > 0 || runtimes.length > 0 || providerIds.length > 0 || models.length > 0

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

  const runtimeSelectOptions = useMemo(
    () => availableRuntimes.map(item => ({ label: item.label, value: item.id })),
    [availableRuntimes],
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

  const runtimeLabelById = useMemo(
    () => new Map(availableRuntimes.map(item => [item.id, item.label])),
    [availableRuntimes],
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

  const activitySourceByDay = useMemo(
    () => (calendarByDay && calendarByDay.length > 0 ? calendarByDay : data?.byDay ?? []),
    [calendarByDay, data?.byDay],
  )

  const activityCalendar = useMemo(
    () =>
      buildActivityCalendarModel({
        byDay: activitySourceByDay,
        range,
        locale,
        ...(data?.generatedAt ? { nowMs: Date.parse(data.generatedAt) || Date.now() } : {}),
      }),
    [activitySourceByDay, data?.generatedAt, locale, range],
  )

  const summary = data?.summary
  const isTrulyEmpty = !loading && !error && data !== null && summary !== undefined
    && summary.sessionCount === 0 && summary.totalTokens === 0
    && activityCalendar.metrics.windowTotalTokens === 0 && !calendarHydrating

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

  const showColdSkeleton = loading && data === null
  const showProgressPill = showColdSkeleton
    || (nodeProgress.active && nodeProgress.total > 1)
    || indexingInProgress
  const progressText = showColdSkeleton
    ? t('usage.loading')
    : nodeProgress.active && nodeProgress.total > 1
    ? `${t('usage.progress.nodes')} ${nodeProgress.completed}/${nodeProgress.total} ${t('usage.progress.devicesUnit')}`
    : t('usage.progress.indexing')

  return (
    <div ref={rootRef} className="cxmu-page cxr-settings-column cxh-tdesign-root" data-model-usage-page="true">
      <div className="cxmu-toolbar">
        <div className="cxmu-toolbar-leading">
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

          {showProgressPill
            ? (
              <span
                className="cxmu-progress-pill"
                role="status"
                data-usage-loading={showColdSkeleton ? 'true' : undefined}
                data-usage-indexing={indexingInProgress ? 'true' : undefined}
                data-usage-progress-pill="true"
              >
                <span className="cxmu-progress-dot" aria-hidden="true" />
                <span>{progressText}</span>
              </span>
            )
            : null}
        </div>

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

          {showRuntimeSelect
            ? (
              <div className="cxmu-select-wrap cxmu-select-wrap--runtime" data-usage-runtime-filter="true">
                <Select
                  multiple
                  clearable
                  minCollapsedNum={1}
                  size="small"
                  className="cxmu-select-field"
                  aria-label={t('usage.filter.runtime')}
                  placeholder={t('usage.filter.runtimeAll')}
                  value={[...runtimes]}
                  options={runtimeSelectOptions}
                  onChange={value => setRuntimes(normalizeSelectValues(value))}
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
              <UsageFilterPill
                key={`node:${id}`}
                prefix={t('usage.filter.node')}
                value={nodeLabelById.get(id) ?? id}
                removeLabel={t('usage.filter.remove')}
                dataAttr={{ 'data-usage-clear-node': id }}
                onRemove={() => setNodeIds(prev => prev.filter(item => item !== id))}
              />
            ))}
            {runtimes.map(id => (
              <UsageFilterPill
                key={`runtime:${id}`}
                prefix={t('usage.filter.runtime')}
                value={runtimeLabelById.get(id) ?? id}
                removeLabel={t('usage.filter.remove')}
                dataAttr={{ 'data-usage-clear-runtime': id }}
                onRemove={() => setRuntimes(prev => prev.filter(item => item !== id))}
              />
            ))}
            {providerIds.map(id => (
              <UsageFilterPill
                key={`provider:${id}`}
                prefix={t('usage.filter.provider')}
                value={providerLabelById.get(id) ?? id}
                removeLabel={t('usage.filter.remove')}
                dataAttr={{ 'data-usage-clear-provider': id }}
                onRemove={() => setProviderIds(prev => prev.filter(item => item !== id))}
              />
            ))}
            {models.map(item => (
              <UsageFilterPill
                key={`model:${item}`}
                prefix={t('usage.filter.model')}
                value={modelOptionLabels.get(item) ?? formatDisplayModelName(item).name}
                title={item}
                removeLabel={t('usage.filter.remove')}
                dataAttr={{ 'data-usage-clear-model': item }}
                onRemove={() => setModels(prev => prev.filter(m => m !== item))}
              />
            ))}
            <Button
              size="small"
              variant="text"
              theme="default"
              className="cxmu-filter-clear-btn"
              icon={<HostIcon token="reset-configuration" size={13} />}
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

      {showColdSkeleton
        ? (
          <UsageColdSkeleton
            calendar={activityCalendar}
            range={range}
            locale={locale}
          />
        )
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
        : isTrulyEmpty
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
            <UsageKpiStrip
              summary={summary}
              calendar={activityCalendar}
              costCardTooltip={costCardTooltip}
              locale={locale}
            />

            <UsageActivityHeatmap
              calendar={activityCalendar}
              range={range}
              locale={locale}
              hydrating={calendarHydrating}
            />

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

            <p className="cxmu-footnote" data-usage-footnote="true">
              {okNodeCount > 1 ? t('usage.footnote.multiNode') : t('usage.footnote')}
              {sqliteFallbackSources > 0
                ? ` ${t('usage.footnote.sqliteFallbackPrefix')}${sqliteFallbackSources.toLocaleString()}${
                  t('usage.footnote.sqliteFallbackSuffix')
                }`
                : ''}
            </p>
          </>
        )
        : null}
    </div>
  )
}

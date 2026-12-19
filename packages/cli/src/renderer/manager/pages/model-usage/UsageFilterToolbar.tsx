import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import type { UsageOverviewFilterNode, UsageOverviewRange } from '../../../../usage-overview-contracts.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import type { ManagerIconToken } from '../../../icons.js'
import { usageCopy, type UsageCopyKey } from './usage-copy.js'

const RANGE_OPTIONS: readonly {
  readonly id: UsageOverviewRange
  readonly copyKey: UsageCopyKey
}[] = [
  { id: '24h', copyKey: 'usage.range.24h' },
  { id: '7d', copyKey: 'usage.range.7d' },
  { id: '30d', copyKey: 'usage.range.30d' },
  { id: 'all', copyKey: 'usage.range.all' },
]

export type UsageFilterKind = 'node' | 'runtime' | 'provider' | 'model'
export type UsageToolbarDensity = 'full' | 'compact-status' | 'icon'

export const USAGE_FILTER_FULL_WIDTHS: Readonly<Record<UsageFilterKind, number>> = Object.freeze({
  node: 136,
  runtime: 152,
  provider: 148,
  model: 144,
})

const TOOLBAR_GAP_PX = 10
const LEADING_GAP_PX = 8
const CONTROL_GAP_PX = 6
const ICON_CONTROL_WIDTH_PX = 34
const DEFAULT_RANGE_WIDTH_PX = 224
const COMPACT_NODE_PROGRESS_WIDTH_PX = 56
const COMPACT_DOT_PROGRESS_WIDTH_PX = 26

export interface UsageToolbarBudgetInput {
  readonly toolbarWidth: number
  readonly rangeWidth: number
  readonly showProgressPill: boolean
  readonly fullProgressWidth: number
  readonly compactProgressWidth: number
  readonly visibleFilters: readonly UsageFilterKind[]
  readonly hasPricingAction: boolean
}

/**
 * Deterministically picks the densest single-row layout that fits inside the
 * measured toolbar width without wrapping or ResizeObserver feedback loops.
 */
export function resolveUsageToolbarDensity(input: UsageToolbarBudgetInput): UsageToolbarDensity {
  if (input.toolbarWidth <= 0) return 'full'
  const rangeWidth = input.rangeWidth > 0 ? input.rangeWidth : DEFAULT_RANGE_WIDTH_PX
  const controlCount = input.visibleFilters.length + (input.hasPricingAction ? 1 : 0)
  const controlGaps = Math.max(0, controlCount - 1) * CONTROL_GAP_PX
  const pricingWidth = input.hasPricingAction ? ICON_CONTROL_WIDTH_PX : 0
  const filtersFullWidth = input.visibleFilters.reduce(
    (sum, kind) => sum + USAGE_FILTER_FULL_WIDTHS[kind],
    0,
  )
  const controlsFullWidth = filtersFullWidth + pricingWidth + controlGaps
  const fullLeadingWidth = rangeWidth + (input.showProgressPill ? LEADING_GAP_PX + input.fullProgressWidth : 0)
  const compactLeadingWidth = rangeWidth + (input.showProgressPill ? LEADING_GAP_PX + input.compactProgressWidth : 0)
  const gapBetweenSides = controlCount > 0 ? TOOLBAR_GAP_PX : 0

  if (input.toolbarWidth >= fullLeadingWidth + gapBetweenSides + controlsFullWidth) {
    return 'full'
  }
  if (input.showProgressPill && input.toolbarWidth >= compactLeadingWidth + gapBetweenSides + controlsFullWidth) {
    return 'compact-status'
  }
  if (input.visibleFilters.length > 0) {
    return 'icon'
  }
  return input.showProgressPill ? 'compact-status' : 'full'
}

function estimateFullProgressWidth(text: string): number {
  let units = 0
  for (const ch of text) {
    units += ch.charCodeAt(0) > 127 ? 12 : 7
  }
  return Math.max(96, Math.min(240, units + 34))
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

function formatFilterTooltip(
  locale: string,
  label: string,
  placeholder: string,
  selectedLabels: readonly string[],
): string {
  const isZh = locale.toLowerCase().startsWith('zh')
  const colon = isZh ? '：' : ': '
  const sep = isZh ? '、' : ', '
  const detail = selectedLabels.length > 0 ? selectedLabels.join(sep) : placeholder
  return `${label}${colon}${detail}`
}

interface FilterSelectOption {
  readonly label: string
  readonly value: string
  readonly title?: string
  readonly content?: ReactNode
}

interface UsageFilterSelectProps {
  readonly filterKind: UsageFilterKind
  readonly dataAttr: string
  readonly iconToken: ManagerIconToken | string
  readonly surfaceToken?: string
  readonly locale: string
  readonly label: string
  readonly placeholder: string
  readonly value: readonly string[]
  readonly selectedLabels: readonly string[]
  readonly options: readonly FilterSelectOption[]
  readonly compactIcon: boolean
  readonly minPopupWidth: number
  readonly onChange: (values: readonly string[]) => void
}

function UsageFilterSelect({
  filterKind,
  dataAttr,
  iconToken,
  surfaceToken,
  locale,
  label,
  placeholder,
  value,
  selectedLabels,
  options,
  compactIcon,
  minPopupWidth,
  onChange,
}: UsageFilterSelectProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const tooltip = useMemo(
    () => formatFilterTooltip(locale, label, placeholder, selectedLabels),
    [label, locale, placeholder, selectedLabels],
  )
  const active = value.length > 0

  useLayoutEffect(() => {
    const input = wrapRef.current?.querySelector<HTMLInputElement>('input')
    if (input) {
      input.setAttribute('aria-label', tooltip)
    }
  }, [tooltip])

  const dataAttrs: Record<string, string | undefined> = {
    [dataAttr]: 'true',
    'data-usage-filter-kind': filterKind,
    'data-usage-filter-active': active ? 'true' : undefined,
    'data-compact': compactIcon ? 'icon' : undefined,
  }

  return (
    <div
      ref={wrapRef}
      className={`cxmu-select-wrap cxmu-select-wrap--${filterKind}`}
      title={tooltip}
      {...dataAttrs}
    >
      <Select
        multiple
        clearable
        minCollapsedNum={1}
        size="small"
        className="cxmu-select-field"
        aria-label={tooltip}
        placeholder={placeholder}
        prefixIcon={
          <HostIcon
            token={iconToken}
            {...(surfaceToken === undefined ? {} : { surfaceToken })}
            size={14}
            className="cxmu-filter-icon"
          />
        }
        popupProps={{
          placement: 'bottom-right',
          overlayClassName: 'cxmu-filter-select-popup',
          overlayInnerStyle: (triggerElement: HTMLElement) => ({
            minWidth: `${Math.max(triggerElement?.offsetWidth ?? 0, minPopupWidth)}px`,
            maxWidth: '320px',
            width: 'auto',
          }),
        }}
        value={[...value]}
        options={[...options]}
        onChange={next => onChange(normalizeSelectValues(next))}
      />
      {active
        ? (
          <span
            className="cxmu-select-active-badge"
            data-usage-filter-count={filterKind}
            aria-hidden="true"
          >
            {value.length}
          </span>
        )
        : null}
    </div>
  )
}

export interface UsageLabeledOption {
  readonly id: string
  readonly label: string
}

export interface UsageFilterToolbarProps {
  readonly locale: string
  readonly range: UsageOverviewRange
  readonly onRangeChange: (range: UsageOverviewRange) => void
  readonly showProgressPill: boolean
  readonly showColdSkeleton: boolean
  readonly indexingInProgress: boolean
  readonly progressText: string
  readonly compactProgressText?: string | undefined
  readonly availableNodes: readonly UsageOverviewFilterNode[]
  readonly availableRuntimes: readonly UsageLabeledOption[]
  readonly availableProviders: readonly UsageLabeledOption[]
  readonly availableModels: readonly string[]
  readonly modelOptionLabels: ReadonlyMap<string, string>
  readonly nodeIds: readonly string[]
  readonly runtimes: readonly string[]
  readonly providerIds: readonly string[]
  readonly models: readonly string[]
  readonly onNodeIdsChange: (values: readonly string[]) => void
  readonly onRuntimesChange: (values: readonly string[]) => void
  readonly onProviderIdsChange: (values: readonly string[]) => void
  readonly onModelsChange: (values: readonly string[]) => void
  readonly onOpenPricing?: (() => void) | undefined
}

export function UsageFilterToolbar({
  locale,
  range,
  onRangeChange,
  showProgressPill,
  showColdSkeleton,
  indexingInProgress,
  progressText,
  compactProgressText,
  availableNodes,
  availableRuntimes,
  availableProviders,
  availableModels,
  modelOptionLabels,
  nodeIds,
  runtimes,
  providerIds,
  models,
  onNodeIdsChange,
  onRuntimesChange,
  onProviderIdsChange,
  onModelsChange,
  onOpenPricing,
}: UsageFilterToolbarProps) {
  const t = (key: UsageCopyKey) => usageCopy(locale, key)

  const showNodeSelect = availableNodes.length > 1 || nodeIds.length > 0
  const showRuntimeSelect = availableRuntimes.length > 1 || runtimes.length > 0
  const showProviderSelect = availableProviders.length > 1 || providerIds.length > 0
  const showModelSelect = availableModels.length > 1 || models.length > 0

  const visibleFilters = useMemo<readonly UsageFilterKind[]>(() => {
    const list: UsageFilterKind[] = []
    if (showNodeSelect) list.push('node')
    if (showRuntimeSelect) list.push('runtime')
    if (showProviderSelect) list.push('provider')
    if (showModelSelect) list.push('model')
    return list
  }, [showModelSelect, showNodeSelect, showProviderSelect, showRuntimeSelect])

  const hostRef = useRef<HTMLDivElement | null>(null)
  const rangeSeatRef = useRef<HTMLDivElement | null>(null)
  const progressPillRef = useRef<HTMLSpanElement | null>(null)
  const measuredFullProgressRef = useRef<{ text: string; width: number } | null>(null)

  const [measuredWidth, setMeasuredWidth] = useState(0)
  const [rangeWidth, setRangeWidth] = useState(0)

  useEffect(() => {
    const hostEl = hostRef.current
    if (!hostEl) return undefined

    const syncSize = () => {
      const nextToolbarWidth = Math.floor(hostEl.clientWidth || hostEl.getBoundingClientRect().width)
      if (nextToolbarWidth > 0) {
        setMeasuredWidth(prev => (prev === nextToolbarWidth ? prev : nextToolbarWidth))
      }
      const nextRangeWidth = Math.ceil(rangeSeatRef.current?.offsetWidth ?? 0)
      if (nextRangeWidth > 0) {
        setRangeWidth(prev => (prev === nextRangeWidth ? prev : nextRangeWidth))
      }
    }

    syncSize()
    const RO = hostEl.ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver
    if (typeof RO !== 'function') return undefined
    const observer = new RO(syncSize)
    observer.observe(hostEl)
    return () => observer.disconnect()
  }, [locale])

  const fullProgressWidth = measuredFullProgressRef.current?.text === progressText
    ? measuredFullProgressRef.current.width
    : estimateFullProgressWidth(progressText)
  const compactProgressWidth = compactProgressText ? COMPACT_NODE_PROGRESS_WIDTH_PX : COMPACT_DOT_PROGRESS_WIDTH_PX

  const density = useMemo(
    () =>
      resolveUsageToolbarDensity({
        toolbarWidth: measuredWidth,
        rangeWidth,
        showProgressPill,
        fullProgressWidth,
        compactProgressWidth,
        visibleFilters,
        hasPricingAction: Boolean(onOpenPricing),
      }),
    [
      compactProgressWidth,
      fullProgressWidth,
      measuredWidth,
      onOpenPricing,
      rangeWidth,
      showProgressPill,
      visibleFilters,
    ],
  )

  useLayoutEffect(() => {
    if (!showProgressPill || density !== 'full') return
    const width = Math.ceil(progressPillRef.current?.offsetWidth ?? 0)
    if (width > 0) {
      measuredFullProgressRef.current = { text: progressText, width }
    }
  }, [density, progressText, showProgressPill])

  const nodeSelectOptions = useMemo<readonly FilterSelectOption[]>(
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
              ? <span className="cxmu-node-option-tag">{usageCopy(locale, 'usage.filter.nodeSelf')}</span>
              : !node.online
              ? <span className="cxmu-node-option-tag">{usageCopy(locale, 'usage.filter.nodeOffline')}</span>
              : null}
          </span>
        ),
      })),
    [availableNodes, locale],
  )

  const runtimeSelectOptions = useMemo<readonly FilterSelectOption[]>(
    () => availableRuntimes.map(item => ({ label: item.label, value: item.id })),
    [availableRuntimes],
  )

  const providerSelectOptions = useMemo<readonly FilterSelectOption[]>(
    () => availableProviders.map(item => ({ label: item.label, value: item.id })),
    [availableProviders],
  )

  const modelSelectOptions = useMemo<readonly FilterSelectOption[]>(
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

  const selectedNodeLabels = useMemo(
    () => nodeIds.map(id => nodeLabelById.get(id) ?? id),
    [nodeIds, nodeLabelById],
  )
  const selectedRuntimeLabels = useMemo(
    () => runtimes.map(id => runtimeLabelById.get(id) ?? id),
    [runtimeLabelById, runtimes],
  )
  const selectedProviderLabels = useMemo(
    () => providerIds.map(id => providerLabelById.get(id) ?? id),
    [providerIds, providerLabelById],
  )
  const selectedModelLabels = useMemo(
    () => models.map(id => modelOptionLabels.get(id) ?? id),
    [modelOptionLabels, models],
  )

  const compactIcon = density === 'icon'
  const measured = measuredWidth > 0

  return (
    <div ref={hostRef} className="cxmu-toolbar-host" data-usage-toolbar-host="true">
      <div
        className="cxmu-toolbar"
        data-usage-toolbar="true"
        data-toolbar-density={density}
        data-toolbar-measured={measured ? 'true' : undefined}
      >
        <div className="cxmu-toolbar-leading">
          <div ref={rangeSeatRef} className="cxmu-range-seat">
            <RadioGroup
              className="cxf-segmented"
              theme="button"
              variant="primary-filled"
              aria-label={t('usage.range.label')}
              value={range}
              onChange={value => {
                if (value === '24h' || value === '7d' || value === '30d' || value === 'all') {
                  onRangeChange(value)
                }
              }}
            >
              {RANGE_OPTIONS.map(opt => (
                <Radio.Button key={opt.id} value={opt.id} data-usage-range={opt.id}>
                  {t(opt.copyKey)}
                </Radio.Button>
              ))}
            </RadioGroup>
          </div>

          {showProgressPill
            ? (
              <span
                ref={progressPillRef}
                className="cxmu-progress-pill"
                role="status"
                title={progressText}
                aria-label={progressText}
                data-usage-loading={showColdSkeleton ? 'true' : undefined}
                data-usage-indexing={indexingInProgress ? 'true' : undefined}
                data-usage-progress-pill="true"
                data-has-compact-label={compactProgressText ? 'true' : 'false'}
              >
                <span className="cxmu-progress-dot" aria-hidden="true" />
                <span className="cxmu-progress-text-full">{progressText}</span>
                {compactProgressText
                  ? <span className="cxmu-progress-text-compact" aria-hidden="true">{compactProgressText}</span>
                  : null}
              </span>
            )
            : null}
        </div>

        <div className="cxmu-toolbar-controls cxf-control-seat">
          {showNodeSelect
            ? (
              <UsageFilterSelect
                filterKind="node"
                dataAttr="data-usage-node-filter"
                iconToken="host:monitor"
                surfaceToken="host:monitor"
                locale={locale}
                label={t('usage.filter.node')}
                placeholder={t('usage.filter.nodeAll')}
                value={nodeIds}
                selectedLabels={selectedNodeLabels}
                options={nodeSelectOptions}
                compactIcon={compactIcon}
                minPopupWidth={220}
                onChange={onNodeIdsChange}
              />
            )
            : null}

          {showRuntimeSelect
            ? (
              <UsageFilterSelect
                filterKind="runtime"
                dataAttr="data-usage-runtime-filter"
                iconToken="runtime"
                locale={locale}
                label={t('usage.filter.runtime')}
                placeholder={t('usage.filter.runtimeAll')}
                value={runtimes}
                selectedLabels={selectedRuntimeLabels}
                options={runtimeSelectOptions}
                compactIcon={compactIcon}
                minPopupWidth={196}
                onChange={onRuntimesChange}
              />
            )
            : null}

          {showProviderSelect
            ? (
              <UsageFilterSelect
                filterKind="provider"
                dataAttr="data-usage-provider-filter"
                iconToken="host:model-services"
                surfaceToken="host:model-services"
                locale={locale}
                label={t('usage.filter.provider')}
                placeholder={t('usage.filter.providerAll')}
                value={providerIds}
                selectedLabels={selectedProviderLabels}
                options={providerSelectOptions}
                compactIcon={compactIcon}
                minPopupWidth={210}
                onChange={onProviderIdsChange}
              />
            )
            : null}

          {showModelSelect
            ? (
              <UsageFilterSelect
                filterKind="model"
                dataAttr="data-usage-model-filter"
                iconToken="models-read"
                locale={locale}
                label={t('usage.filter.model')}
                placeholder={t('usage.filter.modelAll')}
                value={models}
                selectedLabels={selectedModelLabels}
                options={modelSelectOptions}
                compactIcon={compactIcon}
                minPopupWidth={236}
                onChange={onModelsChange}
              />
            )
            : null}

          {onOpenPricing
            ? (
              <IconButton
                icon="settings"
                label={t('usage.action.pricingRules')}
                className="cxmu-pricing-btn"
                data-usage-pricing-entry="true"
                onClick={onOpenPricing}
              />
            )
            : null}
        </div>
      </div>
    </div>
  )
}

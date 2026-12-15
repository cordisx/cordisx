import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Tag } from 'tdesign-react/es/tag/index.js'
import type {
  UsageOfficialPricingCatalogEntry,
  UsageOfficialPricingOverride,
  UsageOverviewResponse,
  UsagePlatformPricingRule,
  UsagePricingApiResponse,
  UsagePricingSettings,
} from '../../../usage-overview-contracts.js'
import { ActionGroup } from '../../host-ui/ActionGroup.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import { HostThemeProjection } from '../../host-theme.js'
import type { ManagerSnapshot } from '../../manager.js'
import { type ManagerTab, ManagerTabs } from '../components/ManagerTabs.js'
import { formatCompactTokens, formatCurrencyCost } from './model-usage/formatters.js'
import { OfficialOverrideDialog, PlatformRuleDialog } from './model-usage/PricingRuleDialogs.js'
import { usageCopy, type UsageCopyKey } from './model-usage/usage-copy.js'

type PricingTabId = 'overrides' | 'platform' | 'catalog'

export type LoadUsagePricingFn = (signal: AbortSignal) => Promise<UsagePricingApiResponse>
export type SaveUsagePricingFn = (settings: UsagePricingSettings) => Promise<UsagePricingApiResponse>
export type LoadRecentUsageFn = (signal: AbortSignal) => Promise<UsageOverviewResponse>

async function defaultLoadPricing(signal: AbortSignal): Promise<UsagePricingApiResponse> {
  const response = await fetch('/api/usage/pricing', { credentials: 'same-origin', signal })
  if (!response.ok) throw new Error(`HTTP_${response.status}`)
  return await response.json() as UsagePricingApiResponse
}

async function defaultSavePricing(settings: UsagePricingSettings): Promise<UsagePricingApiResponse> {
  const response = await fetch('/api/usage/pricing', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(settings),
  })
  if (!response.ok) throw new Error(`HTTP_${response.status}`)
  return await response.json() as UsagePricingApiResponse
}

async function defaultLoadRecentUsage(signal: AbortSignal): Promise<UsageOverviewResponse> {
  const tz = new Date().getTimezoneOffset()
  const response = await fetch(`/api/usage/overview?range=30d&tzOffsetMinutes=${tz}`, {
    credentials: 'same-origin',
    signal,
  })
  if (!response.ok) throw new Error(`HTTP_${response.status}`)
  return await response.json() as UsageOverviewResponse
}

interface UnpricedObservedModel {
  readonly canonicalModel: string
  readonly totalTokens: number
  readonly providerIds: readonly string[]
}

function formatRateTriple(
  currency: string,
  input: number,
  cached: number | undefined,
  output: number,
): string {
  const c = cached ?? input
  return `${formatCurrencyCost(input, currency)} / ${formatCurrencyCost(c, currency)} / ${
    formatCurrencyCost(output, currency)
  } per 1M`
}

/** Dedicated secondary page (`← 消耗概览 / 计价规则`) for managing official overrides, platform rules, and viewing the built-in catalog. */
export function ModelUsagePricingPage({
  snapshot,
  loadPricing = defaultLoadPricing,
  savePricing = defaultSavePricing,
  loadRecentUsage = defaultLoadRecentUsage,
}: {
  readonly snapshot: ManagerSnapshot
  readonly loadPricing?: LoadUsagePricingFn
  readonly savePricing?: SaveUsagePricingFn
  readonly loadRecentUsage?: LoadRecentUsageFn
}) {
  const locale = snapshot.localization.locale
  const t = useCallback((key: UsageCopyKey) => usageCopy(locale, key), [locale])

  const [activeTab, setActiveTab] = useState<PricingTabId>('overrides')
  const [pricing, setPricing] = useState<UsagePricingApiResponse | null>(null)
  const [recentOverview, setRecentOverview] = useState<UsageOverviewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [catalogQuery, setCatalogQuery] = useState('')

  const [overrideDialog, setOverrideDialog] = useState<{
    readonly open: boolean
    readonly editing?: UsageOfficialPricingOverride
    readonly prefillPattern?: string
  }>({ open: false })
  const [platformDialog, setPlatformDialog] = useState<{
    readonly open: boolean
    readonly editing?: UsagePlatformPricingRule
    readonly editingIndex?: number
  }>({ open: false })

  const rootRef = useRef<HTMLDivElement | null>(null)
  const hasLoadedRef = useRef(false)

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

  const refreshAll = useCallback(async (signal?: AbortSignal) => {
    const controller = signal ? undefined : new AbortController()
    const activeSignal = signal ?? controller!.signal
    if (!hasLoadedRef.current) setLoading(true)
    setError(false)
    try {
      const [pricingRes, overviewRes] = await Promise.all([
        loadPricing(activeSignal),
        loadRecentUsage(activeSignal).catch(() => null),
      ])
      if (activeSignal.aborted) return
      hasLoadedRef.current = true
      setPricing(pricingRes)
      if (overviewRes) setRecentOverview(overviewRes)
    } catch {
      if (activeSignal.aborted) return
      setError(true)
    } finally {
      if (!activeSignal.aborted) setLoading(false)
    }
  }, [loadPricing, loadRecentUsage])

  useEffect(() => {
    const controller = new AbortController()
    void refreshAll(controller.signal)
    const revalidate = () => {
      if (document.visibilityState === 'hidden') return
      void refreshAll()
    }
    window.addEventListener('focus', revalidate)
    document.addEventListener('visibilitychange', revalidate)
    return () => {
      window.removeEventListener('focus', revalidate)
      document.removeEventListener('visibilitychange', revalidate)
      controller.abort()
    }
  }, [refreshAll])

  const catalogById = useMemo(() => {
    const map = new Map<string, UsageOfficialPricingCatalogEntry>()
    for (const entry of pricing?.officialCatalog ?? []) map.set(entry.id, entry)
    return map
  }, [pricing?.officialCatalog])

  const unpricedModels = useMemo<readonly UnpricedObservedModel[]>(() => {
    if (!recentOverview) return []
    const byCanonical = new Map<string, { totalTokens: number; providerIds: Set<string> }>()
    for (const row of recentOverview.byModel) {
      if (row.officialCost !== null) continue
      const key = row.canonicalModel || row.model
      const existing = byCanonical.get(key)
      if (existing) {
        existing.totalTokens += row.totalTokens
        for (const p of row.providerIds) existing.providerIds.add(p)
      } else {
        byCanonical.set(key, { totalTokens: row.totalTokens, providerIds: new Set(row.providerIds) })
      }
    }
    return [...byCanonical.entries()]
      .map(([canonicalModel, acc]) => ({
        canonicalModel,
        totalTokens: acc.totalTokens,
        providerIds: [...acc.providerIds],
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
  }, [recentOverview])

  const filteredCatalog = useMemo(() => {
    const list = pricing?.officialCatalog ?? []
    const q = catalogQuery.trim().toLowerCase()
    if (!q) return list
    return list.filter(entry =>
      entry.label.toLowerCase().includes(q)
      || entry.providerGroup.toLowerCase().includes(q)
      || entry.id.toLowerCase().includes(q)
      || entry.patterns.some(p => p.toLowerCase().includes(q))
    )
  }, [catalogQuery, pricing?.officialCatalog])

  const persistSettings = useCallback(async (next: UsagePricingSettings) => {
    setSaving(true)
    setSaveError(false)
    try {
      const updated = await savePricing(next)
      setPricing(updated)
      const controller = new AbortController()
      const refreshedOverview = await loadRecentUsage(controller.signal).catch(() => null)
      if (refreshedOverview) setRecentOverview(refreshedOverview)
      return true
    } catch {
      setSaveError(true)
      return false
    } finally {
      setSaving(false)
    }
  }, [loadRecentUsage, savePricing])

  const handleSaveOverride = useCallback(async (nextOverride: UsageOfficialPricingOverride) => {
    if (!pricing) return
    const exists = pricing.officialOverrides.some(item => item.id === nextOverride.id)
    const officialOverrides = exists
      ? pricing.officialOverrides.map(item => (item.id === nextOverride.id ? nextOverride : item))
      : [...pricing.officialOverrides, nextOverride]
    const ok = await persistSettings({ officialOverrides, platformRules: pricing.platformRules })
    if (ok) setOverrideDialog({ open: false })
  }, [persistSettings, pricing])

  const handleDeleteOverride = useCallback(async (id: string) => {
    if (!pricing) return
    const officialOverrides = pricing.officialOverrides.filter(item => item.id !== id)
    await persistSettings({ officialOverrides, platformRules: pricing.platformRules })
  }, [persistSettings, pricing])

  const handleSavePlatformRule = useCallback(async (nextRule: UsagePlatformPricingRule) => {
    if (!pricing) return
    const idx = platformDialog.editingIndex
    const platformRules = idx !== undefined && idx >= 0 && idx < pricing.platformRules.length
      ? pricing.platformRules.map((item, i) => (i === idx ? nextRule : item))
      : [...pricing.platformRules, nextRule]
    const ok = await persistSettings({ officialOverrides: pricing.officialOverrides, platformRules })
    if (ok) setPlatformDialog({ open: false })
  }, [persistSettings, platformDialog.editingIndex, pricing])

  const handleDeletePlatformRule = useCallback(async (index: number) => {
    if (!pricing) return
    const platformRules = pricing.platformRules.filter((_, i) => i !== index)
    await persistSettings({ officialOverrides: pricing.officialOverrides, platformRules })
  }, [persistSettings, pricing])

  const tabs = useMemo<readonly ManagerTab<PricingTabId>[]>(() => [
    { id: 'overrides', label: t('usage.pricing.tabOverrides'), icon: 'settings' },
    { id: 'platform', label: t('usage.pricing.tabPlatform'), icon: 'models-read' },
    { id: 'catalog', label: t('usage.pricing.tabCatalog'), icon: 'document' },
  ], [t])

  const canEdit = pricing?.canEdit ?? false

  return (
    <div ref={rootRef} className="cxmu-page cxr-settings-column cxh-tdesign-root" data-model-usage-pricing-page="true">
      <ManagerTabs
        label={t('usage.pricing.tabsLabel')}
        tabs={tabs}
        value={activeTab}
        onChange={setActiveTab}
      />

      {saveError
        ? <p className="cxmu-pricing-banner cxmu-pricing-banner--error" role="alert">{t('usage.pricing.saveError')}</p>
        : null}

      {!loading && pricing && !canEdit
        ? <p className="cxmu-pricing-banner" role="status">{t('usage.pricing.readonlyNote')}</p>
        : null}

      {loading && pricing === null
        ? <LoadingState variant="panel" label={t('usage.pricing.loading')} data-usage-pricing-loading="true" />
        : error && pricing === null
        ? (
          <EmptyState
            icon="diagnostics"
            state="error"
            title={t('usage.pricing.errorTitle')}
            description={t('usage.pricing.errorDesc')}
            action={{
              label: t('usage.action.retry'),
              onClick: () => void refreshAll(),
            }}
          />
        )
        : pricing && activeTab === 'overrides'
        ? (
          <div className="cxmu-pricing-stack" data-usage-pricing-tab="overrides">
            {unpricedModels.length > 0
              ? (
                <section className="cxf-section" data-usage-unpriced-section="true">
                  <div className="cxmu-section-header">
                    <div>
                      <h3 className="cxmu-section-title">{t('usage.pricing.unpricedTitle')}</h3>
                      <p className="cxmu-pricing-subdesc">{t('usage.pricing.unpricedDesc')}</p>
                    </div>
                  </div>
                  <div className="cxf-form-grid">
                    <div className="cxmu-rule-list">
                      {unpricedModels.map(item => (
                        <div
                          key={item.canonicalModel}
                          className="cxmu-rule-row"
                          data-usage-unpriced-model={item.canonicalModel}
                        >
                          <div className="cxmu-rule-main">
                            <div className="cxmu-rule-title-row">
                              <span className="cxmu-cell-title">{item.canonicalModel}</span>
                              <Tag size="small" variant="light" theme="default">
                                {formatCompactTokens(item.totalTokens)} tokens
                              </Tag>
                            </div>
                            {item.providerIds.length > 0
                              ? <span className="cxmu-cell-meta">{item.providerIds.join(' · ')}</span>
                              : null}
                          </div>
                          {canEdit
                            ? (
                              <Button
                                size="small"
                                variant="outline"
                                data-configure-unpriced={item.canonicalModel}
                                onClick={() => setOverrideDialog({ open: true, prefillPattern: item.canonicalModel })}
                              >
                                {t('usage.pricing.configurePrice')}
                              </Button>
                            )
                            : null}
                        </div>
                      ))}
                    </div>
                  </div>
                </section>
              )
              : null}

            <section className="cxf-section" data-usage-overrides-section="true">
              <div className="cxmu-section-header">
                <h3 className="cxmu-section-title">{t('usage.pricing.overridesTitle')}</h3>
                {canEdit
                  ? (
                    <IconButton
                      icon="add"
                      label={t('usage.pricing.addOverride')}
                      data-pricing-add-override="true"
                      onClick={() => setOverrideDialog({ open: true })}
                    />
                  )
                  : null}
              </div>

              {pricing.officialOverrides.length === 0
                ? (
                  <EmptyState
                    family="model-services"
                    icon="models-read"
                    presentation="compact"
                    state="empty"
                    title={t('usage.pricing.overridesEmptyTitle')}
                    description={t('usage.pricing.overridesEmptyDesc')}
                  />
                )
                : (
                  <div className="cxf-form-grid">
                    <div className="cxmu-rule-list">
                      {pricing.officialOverrides.map(item => {
                        const target = item.aliasCatalogId ? catalogById.get(item.aliasCatalogId) : undefined
                        const rateDetail = item.mode === 'alias'
                          ? (target
                            ? `${target.label} (${
                              formatRateTriple(
                                target.currency,
                                target.inputPerMillion,
                                target.cachedInputPerMillion,
                                target.outputPerMillion,
                              )
                            })`
                            : item.aliasCatalogId ?? '—')
                          : formatRateTriple(
                            item.currency ?? 'USD',
                            item.inputPerMillion ?? 0,
                            item.cachedInputPerMillion,
                            item.outputPerMillion ?? 0,
                          )
                        return (
                          <div key={item.id} className="cxmu-rule-row" data-usage-override-row={item.id}>
                            <div className="cxmu-rule-main">
                              <div className="cxmu-rule-title-row">
                                <span className="cxmu-cell-title">{item.modelPattern}</span>
                                <Tag
                                  size="small"
                                  variant="light-outline"
                                  theme={item.mode === 'alias' ? 'primary' : 'warning'}
                                >
                                  {item.mode === 'alias'
                                    ? t('usage.pricing.modeAlias')
                                    : t('usage.pricing.modeCustom')}
                                </Tag>
                                {item.label ? <span className="cxmu-cell-meta">{item.label}</span> : null}
                              </div>
                              <span className="cxmu-cell-meta">{rateDetail}</span>
                            </div>
                            {canEdit
                              ? (
                                <ActionGroup>
                                  <IconButton
                                    icon="edit"
                                    label={t('usage.pricing.edit')}
                                    data-edit-override={item.id}
                                    disabled={saving}
                                    onClick={() => setOverrideDialog({ open: true, editing: item })}
                                  />
                                  <IconButton
                                    icon="delete"
                                    label={t('usage.pricing.delete')}
                                    data-delete-override={item.id}
                                    disabled={saving}
                                    onClick={() =>
                                      void handleDeleteOverride(item.id)}
                                  />
                                </ActionGroup>
                              )
                              : null}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
            </section>
          </div>
        )
        : pricing && activeTab === 'platform'
        ? (
          <section className="cxf-section" data-usage-pricing-tab="platform">
            <div className="cxmu-section-header">
              <h3 className="cxmu-section-title">{t('usage.pricing.platformTitle')}</h3>
              {canEdit
                ? (
                  <IconButton
                    icon="add"
                    label={t('usage.pricing.addPlatform')}
                    data-pricing-add-platform="true"
                    onClick={() => setPlatformDialog({ open: true })}
                  />
                )
                : null}
            </div>

            {pricing.platformRules.length === 0
              ? (
                <EmptyState
                  family="model-services"
                  icon="models-read"
                  presentation="compact"
                  state="empty"
                  title={t('usage.pricing.platformEmptyTitle')}
                  description={t('usage.pricing.platformEmptyDesc')}
                />
              )
              : (
                <div className="cxf-form-grid">
                  <div className="cxmu-rule-list">
                    {pricing.platformRules.map((rule, index) => {
                      const title = rule.label || rule.modelPattern || rule.providerId || rule.id || `#${index + 1}`
                      const rateSummary = rule.inputPerMillion !== undefined && rule.outputPerMillion !== undefined
                        ? formatRateTriple(
                          rule.currency ?? 'USD',
                          rule.inputPerMillion,
                          rule.cachedInputPerMillion,
                          rule.outputPerMillion,
                        )
                        : `${t('usage.pricing.multiplierBadge')}${rule.multiplier ?? 1}`
                      return (
                        <div
                          key={rule.id ?? `${rule.providerId ?? '*'}:${rule.modelPattern ?? '*'}:${index}`}
                          className="cxmu-rule-row"
                          data-usage-platform-row={rule.id ?? String(index)}
                        >
                          <div className="cxmu-rule-main">
                            <div className="cxmu-rule-title-row">
                              <span className="cxmu-cell-title">{title}</span>
                              <Tag size="small" variant="light" theme="default">
                                {rule.providerId ?? t('usage.pricing.allProviders')}
                              </Tag>
                              {rule.modelPattern
                                ? <Tag size="small" variant="light-outline" theme="primary">{rule.modelPattern}</Tag>
                                : null}
                            </div>
                            <span className="cxmu-cell-meta">{rateSummary}</span>
                          </div>
                          {canEdit
                            ? (
                              <ActionGroup>
                                <IconButton
                                  icon="edit"
                                  label={t('usage.pricing.edit')}
                                  data-edit-platform={rule.id ?? String(index)}
                                  disabled={saving}
                                  onClick={() => setPlatformDialog({ open: true, editing: rule, editingIndex: index })}
                                />
                                <IconButton
                                  icon="delete"
                                  label={t('usage.pricing.delete')}
                                  data-delete-platform={rule.id ?? String(index)}
                                  disabled={saving}
                                  onClick={() =>
                                    void handleDeletePlatformRule(index)}
                                />
                              </ActionGroup>
                            )
                            : null}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
          </section>
        )
        : pricing
        ? (
          <div className="cxmu-pricing-stack" data-usage-pricing-tab="catalog">
            <SearchToolbar
              value={catalogQuery}
              onChange={setCatalogQuery}
              aria-label={t('usage.pricing.catalogSearchLabel')}
              placeholder={t('usage.pricing.catalogSearchPlaceholder')}
              data-usage-catalog-search="true"
            />
            {filteredCatalog.length === 0
              ? (
                <EmptyState
                  family="model-services"
                  icon="models-read"
                  presentation="compact"
                  state="empty"
                  title={t('usage.pricing.catalogEmpty')}
                />
              )
              : (
                <div className="cxf-form-grid">
                  <div className="cxmu-table-wrap">
                    <table className="cxmu-table" data-usage-catalog-table="true">
                      <thead>
                        <tr>
                          <th>{t('usage.pricing.colProvider')}</th>
                          <th>{t('usage.pricing.colModel')}</th>
                          <th>{t('usage.pricing.colPatterns')}</th>
                          <th className="cxmu-col-num">{t('usage.pricing.colInputRate')}</th>
                          <th className="cxmu-col-num">{t('usage.pricing.colCachedRate')}</th>
                          <th className="cxmu-col-num">{t('usage.pricing.colOutputRate')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredCatalog.map(entry => (
                          <tr key={entry.id} data-usage-catalog-row={entry.id}>
                            <td>
                              <Tag size="small" variant="light" theme="default">
                                {entry.providerGroup}
                              </Tag>
                            </td>
                            <td className="cxmu-cell-title">{entry.label}</td>
                            <td>
                              <span className="cxmu-catalog-patterns" title={entry.patterns.join(', ')}>
                                {entry.patterns.slice(0, 3).join(', ')}
                                {entry.patterns.length > 3 ? ` +${entry.patterns.length - 3}` : ''}
                              </span>
                            </td>
                            <td className="cxmu-col-num">
                              {formatCurrencyCost(entry.inputPerMillion, entry.currency)}
                            </td>
                            <td className="cxmu-col-num cxmu-col-muted">
                              {formatCurrencyCost(entry.cachedInputPerMillion, entry.currency)}
                            </td>
                            <td className="cxmu-col-num">
                              {formatCurrencyCost(entry.outputPerMillion, entry.currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
          </div>
        )
        : null}

      <OfficialOverrideDialog
        open={overrideDialog.open}
        initial={overrideDialog.editing}
        prefillPattern={overrideDialog.prefillPattern}
        catalog={pricing?.officialCatalog ?? []}
        saving={saving}
        locale={locale}
        onClose={() =>
          setOverrideDialog({ open: false })}
        onSave={handleSaveOverride}
      />

      <PlatformRuleDialog
        open={platformDialog.open}
        initial={platformDialog.editing}
        saving={saving}
        locale={locale}
        onClose={() => setPlatformDialog({ open: false })}
        onSave={handleSavePlatformRule}
      />
    </div>
  )
}

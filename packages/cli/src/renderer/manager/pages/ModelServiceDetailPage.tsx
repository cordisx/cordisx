import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { CordisXRouteReference } from '../../../contracts.js'
import { inferModelBrand } from '../../../model-selector-branding.js'
import type { ManagerModel } from '../../manager.js'
import type { CatalogClientState } from '../../model-catalog-client.js'
import { modelProviderCopy } from '../../model-provider-copy.js'
import type { HostModelProvider, ModelProviderSnapshot } from '../../model-providers.js'
import { modelStartupLabel } from '../../model-startup-status.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../host-ui/ModelBrandIcon.js'
import { managerCopy, productLocale } from '../../ui-copy.js'
import { ManagerBrowseSearch } from '../components/ManagerBrowseSearch.js'
import type { ManagerRouter } from '../model/routes.js'
import { useManagerModelDefaultPreferences } from '../model/model-default-preferences.js'
import css from '../../model-providers.css?inline'
import pageCss from './model-services.css?inline'
import catalogCss from './model-catalog/model-catalog.css?inline'
import editorCss from './model-catalog/model-service-editor.css?inline'
import detailCss from './model-service-detail.css?inline'
import devicesCss from './model-catalog/model-service-devices.css?inline'
import { CatalogBinding, catalogQuery, catalogTime } from './model-catalog/CatalogBinding.js'
import { ModelServiceDevicesTab } from './model-catalog/ModelServiceDevicesTab.js'
import { useMeshModelServices } from './model-catalog/useMeshModelServices.js'
import { useManagerPermissions } from '../model/rbac-client.js'
import { ServiceEditor } from './model-catalog/SharedModelServices.js'
import { ProviderQuotaCard } from './model-catalog/ProviderQuotaCard.js'
import { useProviderQuotas } from './model-catalog/RuntimeSubscriptionsSection.js'
import {
  computeVisibleModelGroup,
  formatModelCountBadge,
  hasLiveProviderQuota,
  HiddenModelsToggle,
  ModelRowActions,
  ModelRowStateBadges,
  ProviderCapabilityPills,
  ProviderIconBadge,
  sharedServiceToProviderSnapshot,
} from './model-catalog/UnifiedProviderCards.js'
import { useProgressiveModelRows } from './model-catalog/model-service-list.js'
import {
  partitionAndOrderModels,
  resolveEffectiveDefaultModelId,
  resolveModelPreferencesClient,
  useModelPreferences,
} from './model-catalog/useModelPreferences.js'
import { useSharedModelServicesController } from './model-catalog/useSharedModelServices.js'

const emptyProviders: ModelProviderSnapshot = { providers: [], entries: [], loading: false }
const emptyCatalog: CatalogClientState = { epoch: '', sequence: 0, views: [], connected: false, loading: false }
const noop = () => () => {}

function PluginModelProviderDetail({
  model,
  router,
  owner,
  detailRoute,
  locale,
  headerActionsSeat,
  onFallback,
}: {
  readonly model: ManagerModel
  readonly router: ManagerRouter
  readonly owner: string
  readonly detailRoute: CordisXRouteReference
  readonly locale: string
  readonly headerActionsSeat?: HTMLElement | null | undefined
  readonly onFallback: () => void
}) {
  const seat = useRef<HTMLDivElement>(null)
  const activeMount = useRef<Awaited<ReturnType<NonNullable<ManagerModel['mountModelProviderDetail']>>> | undefined>(
    undefined,
  )
  const [routeStack, setRouteStack] = useState<readonly CordisXRouteReference[]>(() => [detailRoute])
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [retryNonce, setRetryNonce] = useState(0)
  const detailRouteKey = JSON.stringify(detailRoute)
  const zh = productLocale(locale) === 'zh-CN'

  useEffect(() => {
    setRouteStack([detailRoute])
  }, [owner, detailRouteKey])

  const activeReference = routeStack.at(-1) ?? detailRoute
  const activeReferenceKey = JSON.stringify(activeReference)
  const presentation = model.modelProviderDetailPresentation?.(owner, activeReference)

  useEffect(() => {
    if (headerActionsSeat === null) return
    return () => {
      activeMount.current?.abort()
      activeMount.current = undefined
      void model.closeManagerContent?.()
    }
  }, [model, owner, headerActionsSeat])

  useEffect(() => {
    if (seat.current === null || headerActionsSeat === null) return
    if (model.mountModelProviderDetail === undefined) {
      setState('error')
      return
    }
    if (!activeMount.current) setState('loading')
    let disposed = false
    void model.mountModelProviderDetail(owner, activeReference, seat.current, {
      navigate: async next => {
        setRouteStack(current => [...current, next])
      },
      back: async () => {
        setRouteStack(current => {
          if (current.length > 1) return current.slice(0, -1)
          router.navigate({ kind: 'primary', page: 'model-services' })
          return current
        })
      },
      ...(headerActionsSeat == null ? {} : { headerActions: headerActionsSeat }),
    }).then(mounted => {
      if (disposed) return
      activeMount.current = mounted
      setState('ready')
    }).catch(error => {
      if (disposed) return
      console.warn('[cordisx] model provider detail mount failed:', owner, error)
      activeMount.current?.abort()
      activeMount.current = undefined
      void model.closeManagerContent?.()
      setState('error')
    })
    return () => {
      disposed = true
    }
  }, [model, owner, activeReferenceKey, router, headerActionsSeat, retryNonce])

  return (
    <section
      className="cxr-page cxr-manager-content-page cxmsd-plugin-host"
      data-model-service-detail-mode="plugin"
      data-model-service-detail-owner={owner}
      data-content-inset={presentation?.contentInset ?? 'standard'}
    >
      <style>{detailCss}</style>
      <div className="cxr-manager-content-panel">
        {state === 'loading'
          ? (
            <EmptyState
              icon="models-read"
              family="model-services"
              presentation="compact"
              state="loading"
              title={managerCopy(locale, 'manager.content.loading')}
            />
          )
          : null}
        {state === 'error'
          ? (
            <div className="cxmsd-plugin-error" data-model-service-detail-error="true">
              <EmptyState
                icon="models-read"
                family="model-services"
                presentation="compact"
                state="error"
                title={managerCopy(locale, 'manager.content.failed')}
              />
              <Button tag="button" variant="outline" onClick={() => setRetryNonce(n => n + 1)}>
                {zh ? '重试' : 'Retry'}
              </Button>
              <Button tag="button" variant="outline" onClick={onFallback}>
                {zh ? '查看默认模型服务详情' : 'View default model service details'}
              </Button>
            </div>
          )
          : null}
        <div
          ref={seat}
          className="cxr-manager-content-seat"
          data-cordisx-manager-content-seat="true"
          hidden={state === 'error'}
        />
      </div>
    </section>
  )
}

function DefaultModelServiceDetail({
  providerId,
  provider,
  view,
  model,
  router,
  locale,
}: {
  readonly providerId: string
  readonly provider: HostModelProvider | undefined
  readonly view: CatalogClientState['views'][number] | undefined
  readonly model: ManagerModel
  readonly router: ManagerRouter
  readonly locale: string
}) {
  const registry = model.modelProviders
  const state = useSyncExternalStore(registry?.subscribe ?? noop, registry?.snapshot ?? (() => emptyProviders))
  const client = registry?.management
  const sharedClient = registry?.standaloneModelServices ?? client
  const catalog = useSyncExternalStore(client?.subscribe ?? noop, client?.snapshot ?? (() => emptyCatalog))
  const rootRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const zh = productLocale(locale) === 'zh-CN'
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const copy = modelProviderCopy(locale)

  const hostView = rootRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const providerQuotas = useProviderQuotas({ view: hostView })
  const meshServices = useMeshModelServices({ view: hostView })
  const managerPolicy = useManagerPermissions(hostView)
  const canManageDevices = managerPolicy.can('host.mesh.manage') || managerPolicy.can('host.models.manage')
  const serviceDeviceSummary = meshServices.getServiceSummary(providerId)
  const hasLiveQuota = hasLiveProviderQuota(providerQuotas.get(providerId))
  const userSelectedTabRef = useRef(false)
  const [activeTab, setActiveTab] = useState<'quota' | 'models' | 'devices'>(() => (hasLiveQuota ? 'quota' : 'models'))

  useEffect(() => {
    userSelectedTabRef.current = false
    setActiveTab(hasLiveQuota ? 'quota' : 'models')
  }, [providerId])

  useEffect(() => {
    if (!userSelectedTabRef.current) {
      setActiveTab(hasLiveQuota ? 'quota' : 'models')
    }
  }, [hasLiveQuota])

  const shared = useSharedModelServicesController({
    client: sharedClient,
    locale,
    reconcile: registry?.standaloneModelServices !== undefined || client?.modelServicesWritable === false,
    onMutated: () => {
      void registry?.refresh()
      void client?.refresh()
    },
  })

  const revalidateRef = useRef({ registry, client, reloadShared: shared.reload })
  revalidateRef.current = { registry, client, reloadShared: shared.reload }

  useEffect(() => {
    const win = rootRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const doc = win?.document ?? (typeof document !== 'undefined' ? document : null)
    if (!win || !doc) return
    const revalidate = () => {
      void revalidateRef.current.registry?.refresh()
      void revalidateRef.current.client?.refresh()
      void revalidateRef.current.reloadShared()
    }
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') revalidate()
    }
    win.addEventListener('focus', revalidate)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      win.removeEventListener('focus', revalidate)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  const sharedService = useMemo(
    () => shared.services.find(item => item.id === providerId),
    [shared.services, providerId],
  )
  const preferencesClient = resolveModelPreferencesClient(registry?.standaloneModelServices, client, sharedClient)
  const layeredModelPrefs = useManagerModelDefaultPreferences()
  const modelPreferences = useModelPreferences({
    client: preferencesClient,
    locale,
    onMutated: () => {
      void registry?.refresh()
      void client?.refresh()
    },
  })
  const providerModelPreferences = useMemo(() => {
    const base = modelPreferences.forProvider(providerId)
    if (!layeredModelPrefs.layeredMeta.synced) return base
    return {
      ...base,
      setDefault: async (modelId: string) => {
        await base.setDefault(modelId)
        if (
          !layeredModelPrefs.layeredMeta.locked.defaultProvider && !layeredModelPrefs.layeredMeta.locked.defaultModel
        ) {
          layeredModelPrefs.updatePreferences({
            defaultProvider: providerId,
            defaultModel: modelId.trim(),
          })
        }
      },
    }
  }, [layeredModelPrefs, modelPreferences, providerId])

  const effectiveProvider: HostModelProvider | undefined = useMemo(() => {
    if (provider) return provider
    if (sharedService) return sharedServiceToProviderSnapshot(sharedService, '', true).provider
    return undefined
  }, [provider, sharedService])

  const normalized = catalogQuery(query)
  const displayTitle = sharedService?.displayName ?? effectiveProvider?.title ?? view?.title ?? providerId
  const allStandaloneModels = effectiveProvider?.models ?? []
  const filteredStandaloneModels = useMemo(
    () =>
      normalized === ''
        ? allStandaloneModels
        : allStandaloneModels.filter(item => catalogQuery(`${item.id} ${item.label}`).includes(normalized)),
    [allStandaloneModels, normalized],
  )
  const prefs = modelPreferences.available ? providerModelPreferences.preferences : undefined
  const { visible: visibleModels, hidden: hiddenModels } = useMemo(
    () => partitionAndOrderModels(filteredStandaloneModels, item => item.id, prefs),
    [filteredStandaloneModels, prefs],
  )
  const allModelIds = useMemo(() => new Set(allStandaloneModels.map(item => item.id)), [allStandaloneModels])
  const effectiveDefaultModelId = resolveEffectiveDefaultModelId(effectiveProvider?.defaultModelId, prefs, allModelIds)
  const pinnedSet = useMemo(() => new Set(prefs?.pinnedModelIds ?? []), [prefs?.pinnedModelIds])
  const favoriteSet = useMemo(() => new Set(prefs?.favoriteModelIds ?? []), [prefs?.favoriteModelIds])
  const showHiddenEffective = hiddenModels.length > 0 && (showHidden || normalized !== '' && visibleModels.length === 0)
  const rows = useProgressiveModelRows(visibleModels.length, normalized)

  const loading = state.loading || catalog.loading
  const notFound = !loading && !effectiveProvider && !view && !sharedService

  if (loading && !effectiveProvider && !view && !sharedService) {
    return (
      <div className="cxr-settings-column cxr-settings-column--browse" data-settings-layout="browse">
        <style>{`${css}\n${pageCss}\n${catalogCss}\n${editorCss}\n${detailCss}`}</style>
        <EmptyState
          family="model-services"
          icon="models-read"
          state="loading"
          title={t('empty.modelsLoading')}
          description={t('empty.modelsLoadingHelp')}
        />
      </div>
    )
  }

  if (notFound) {
    return (
      <div
        className="cxr-settings-column cxr-settings-column--browse"
        data-settings-layout="browse"
        data-model-service-detail-not-found="true"
      >
        <style>{`${css}\n${pageCss}\n${catalogCss}\n${editorCss}\n${detailCss}`}</style>
        <EmptyState
          family="model-services"
          icon="models-read"
          state="empty"
          title={zh ? '未找到该模型服务' : 'Model service not found'}
          description={zh
            ? `模型服务 “${providerId}” 不可用或已被移除。`
            : `Model service "${providerId}" is unavailable or has been removed.`}
          action={{
            label: zh ? '返回模型服务' : 'Back to model services',
            onClick: () => router.navigate({ kind: 'primary', page: 'model-services' }),
          }}
        />
      </div>
    )
  }

  const totalModels = view?.sourceCount ?? allStandaloneModels.length
  const statusInfo = (() => {
    if (sharedService && !sharedService.enabled) {
      return { label: t('catalog.sharedServiceDisabled'), tone: 'muted' as const }
    }
    if (effectiveProvider?.startup) {
      const label = modelStartupLabel(effectiveProvider.startup, locale)
      const startupState = effectiveProvider.startup.state
      return {
        label,
        tone: startupState === 'ready'
          ? 'accent' as const
          : startupState === 'failed' || startupState === 'auth-required'
          ? 'warning' as const
          : 'source' as const,
      }
    }
    if (view?.credentialState === 'unset') {
      return { label: t('catalog.credentialRequired'), tone: 'warning' as const }
    }
    if (view?.outcome === 'error') {
      return { label: t('catalog.error'), tone: 'warning' as const }
    }
    if (view?.activity && view.activity !== 'idle') {
      return { label: t('catalog.refreshing'), tone: 'source' as const }
    }
    return { label: zh ? '已就绪' : 'Ready', tone: 'accent' as const }
  })()

  const tabOrder: readonly ('quota' | 'models' | 'devices')[] = ['quota', 'models', 'devices']

  return (
    <div
      ref={rootRef}
      className="cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
      data-model-service-detail-mode="default"
      data-model-service-detail-id={providerId}
    >
      <style>{`${css}\n${pageCss}\n${catalogCss}\n${editorCss}\n${detailCss}\n${devicesCss}`}</style>
      <section className="cxr-page cxmsd-page">
        <header className="cxmsd-hero">
          <div className="cxmsd-hero-top">
            <div className="cxmsd-hero-identity">
              <ProviderIconBadge
                providerId={providerId}
                title={displayTitle}
                baseUrl={sharedService?.baseUrl}
                selectorBrand={sharedService?.selectorBrand ?? effectiveProvider?.selectorBrand}
                icon={sharedService?.icon ?? effectiveProvider?.icon}
                startup={effectiveProvider?.startup}
                startupState={state.startup}
                locale={locale}
                modelCount={totalModels > 0 ? totalModels : undefined}
                modelCountLabel={totalModels > 0
                  ? formatModelCountBadge(totalModels, copy.models, locale)
                  : undefined}
              />
              <div className="cxmsd-hero-heading">
                <div className="cxmsd-hero-title-row">
                  <h2 className="cxmsd-hero-title">{displayTitle}</h2>
                  {displayTitle.toLocaleLowerCase() === providerId.toLocaleLowerCase()
                    ? null
                    : <code>{providerId}</code>}
                  <span className="cxms-pill" data-tone={statusInfo.tone} data-detail-status="true">
                    {statusInfo.label}
                  </span>
                  {effectiveProvider?.readOnly
                    ? <span className="cxms-pill" data-tone="muted">{zh ? '只读' : 'Read-only'}</span>
                    : null}
                </div>
                <ProviderCapabilityPills providerId={providerId} sharedService={sharedService} locale={locale} />
              </div>
            </div>
            <div className="cxmsd-hero-actions">
              {sharedService && shared.canMutate && shared.okState
                ? (
                  <>
                    <IconButton
                      tag="button"
                      icon="edit"
                      label={`${t('catalog.sharedServiceEdit')} ${sharedService.displayName}`}
                      onClick={() =>
                        shared.changeEditing(
                          shared.editing ? undefined : { id: sharedService.id, base: shared.okState! },
                        )}
                    />
                    <IconButton
                      tag="button"
                      icon="delete"
                      theme="danger"
                      label={`${t('catalog.sharedServiceDelete')} ${sharedService.displayName}`}
                      onClick={() => {
                        void shared.removeOne(sharedService.id).then(() => {
                          router.navigate({ kind: 'primary', page: 'model-services' })
                        })
                      }}
                    />
                  </>
                )
                : null}
            </div>
          </div>

          <dl className="cxmsd-meta-grid">
            <div className="cxmsd-meta-item">
              <dt>{zh ? '服务标识' : 'Provider ID'}</dt>
              <dd>
                <code>{providerId}</code>
              </dd>
            </div>
            <div className="cxmsd-meta-item">
              <dt>{zh ? '模型数量' : 'Models'}</dt>
              <dd>{totalModels}</dd>
            </div>
            {effectiveProvider?.pluginId
              ? (
                <div className="cxmsd-meta-item">
                  <dt>{zh ? '来源插件' : 'Plugin'}</dt>
                  <dd>
                    <code>{effectiveProvider.pluginId}</code>
                  </dd>
                </div>
              )
              : null}
            {sharedService?.baseUrl
              ? (
                <div className="cxmsd-meta-item">
                  <dt>{t('catalog.endpoint')}</dt>
                  <dd>
                    <code>{sharedService.baseUrl}</code>
                  </dd>
                </div>
              )
              : null}
            {effectiveDefaultModelId
              ? (
                <div className="cxmsd-meta-item">
                  <dt>{zh ? '默认模型' : 'Default model'}</dt>
                  <dd>
                    <code>{effectiveDefaultModelId}</code>
                  </dd>
                </div>
              )
              : null}
          </dl>
        </header>

        {sharedService && shared.editing !== undefined && shared.okState
          ? (
            <section className="cxmsd-section" data-detail-shared-editor="true">
              <div className="cxmsd-section-header">
                <h3 className="cxmsd-section-title">{t('catalog.sharedServiceEdit')}</h3>
              </div>
              <ServiceEditor
                key={sharedService.id}
                service={sharedService}
                locale={locale}
                save={async input => {
                  const error = await shared.saveOne(input)
                  if (error === undefined) shared.changeEditing(undefined)
                  return error
                }}
                close={() => shared.changeEditing(undefined)}
                canSave={shared.canMutate}
                showHeading={false}
              />
            </section>
          )
          : null}

        <div
          className="cxmsd-tabs"
          role="tablist"
          data-detail-tabs="true"
          aria-label={zh ? '服务详情视图' : 'Service detail views'}
        >
          {tabOrder.map(tabId => {
            const selected = activeTab === tabId
            return (
              <button
                key={tabId}
                type="button"
                role="tab"
                id={`cxmsd-tab-${tabId}`}
                className="cxmsd-tab"
                aria-selected={selected}
                aria-controls={`cxmsd-panel-${tabId}`}
                data-detail-tab={tabId}
                onClick={() => {
                  userSelectedTabRef.current = true
                  setActiveTab(tabId)
                }}
              >
                <span>
                  {tabId === 'quota'
                    ? (zh ? '消耗与额度' : 'Usage & Quota')
                    : tabId === 'models'
                    ? (zh ? '模型列表' : 'Models')
                    : (zh ? '设备' : 'Devices')}
                </span>
                {tabId === 'models' && totalModels > 0
                  ? <span className="cxmsd-tab-count">{totalModels}</span>
                  : tabId === 'devices' && serviceDeviceSummary && serviceDeviceSummary.devices.length > 0
                  ? <span className="cxmsd-tab-count">{serviceDeviceSummary.devices.length}</span>
                  : null}
              </button>
            )
          })}
        </div>

        {activeTab === 'quota'
          ? (
            <div
              role="tabpanel"
              id="cxmsd-panel-quota"
              aria-labelledby="cxmsd-tab-quota"
              data-detail-tabpanel="quota"
            >
              <ProviderQuotaCard providerId={providerId} locale={locale} embedded />
            </div>
          )
          : activeTab === 'devices'
          ? (
            <div
              role="tabpanel"
              id="cxmsd-panel-devices"
              aria-labelledby="cxmsd-tab-devices"
            >
              <ModelServiceDevicesTab
                serviceId={providerId}
                summary={serviceDeviceSummary}
                allDevices={meshServices.devices}
                canManage={canManageDevices}
                zh={zh}
                onSave={meshServices.saveServiceDevices}
              />
            </div>
          )
          : (
            <div
              role="tabpanel"
              id="cxmsd-panel-models"
              aria-labelledby="cxmsd-tab-models"
              data-detail-tabpanel="models"
            >
              {view
                ? (
                  <section className="cxmsd-section" data-detail-diagnostics="true">
                    <div className="cxmsd-section-header">
                      <h3 className="cxmsd-section-title">{t('catalog.diagnostics')}</h3>
                    </div>
                    <dl className="cxmsd-diagnostics-grid">
                      <div>
                        <dt>{t('catalog.diagnostics')}</dt>
                        <dd>
                          <code>{view.diagnostics.code ?? view.outcome}</code>
                        </dd>
                      </div>
                      <div>
                        <dt>{t('catalog.scope')}</dt>
                        <dd>{t(view.diagnostics.scopeConfirmed ? 'catalog.scope' : 'catalog.unconfirmed')}</dd>
                      </div>
                      <div>
                        <dt>{t('catalog.source')}</dt>
                        <dd>
                          {t(
                            view.diagnostics.targetState === 'conflict'
                              ? 'catalog.targetConflict'
                              : `catalog.${view.diagnostics.targetState}`,
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>{t('catalog.lastAttempt')}</dt>
                        <dd>{catalogTime(view.diagnostics.lastAttemptAt, locale)}</dd>
                      </div>
                      <div>
                        <dt>{t('catalog.retryAt')}</dt>
                        <dd>{catalogTime(view.diagnostics.retryAt, locale)}</dd>
                      </div>
                    </dl>
                  </section>
                )
                : null}

              {view && client
                ? (
                  <section className="cxmsd-section" data-detail-catalog-binding="true">
                    <div className="cxmsd-section-header">
                      <h3 className="cxmsd-section-title">{copy.models}</h3>
                      <span className="cxmsd-section-count">
                        {formatModelCountBadge(totalModels, copy.models, locale)}
                      </span>
                    </div>
                    <div className="cxmsd-models-search">
                      <ManagerBrowseSearch kind="model-services" locale={locale} value={query} onChange={setQuery} />
                    </div>
                    <div className="cxmsd-binding-wrap">
                      <CatalogBinding
                        view={view}
                        client={client}
                        provider={effectiveProvider}
                        sharedService={sharedService}
                        canMutateShared={shared.canMutate}
                        editingLocked={shared.editing !== undefined}
                        onEditShared={sharedService && shared.okState
                          ? () => shared.changeEditing({ id: sharedService.id, base: shared.okState! })
                          : undefined}
                        onDeleteShared={sharedService
                          ? () => {
                            void shared.removeOne(sharedService.id).then(() => {
                              router.navigate({ kind: 'primary', page: 'model-services' })
                            })
                          }
                          : undefined}
                        locale={locale}
                        query={normalized}
                        filters={new Set()}
                        connected={catalog.connected}
                        startupState={state.startup}
                        expanded={true}
                        onExpandedChange={() => {}}
                        modelPreferences={providerModelPreferences}
                      />
                    </div>
                  </section>
                )
                : (
                  <section className="cxmsd-section" data-detail-models-list="true">
                    <div className="cxmsd-section-header">
                      <h3 className="cxmsd-section-title">{copy.models}</h3>
                      <span className="cxmsd-section-count">
                        {formatModelCountBadge(totalModels, copy.models, locale)}
                      </span>
                    </div>
                    {allStandaloneModels.length > 0
                      ? (
                        <div className="cxmsd-models-search">
                          <ManagerBrowseSearch
                            kind="model-services"
                            locale={locale}
                            value={query}
                            onChange={setQuery}
                          />
                        </div>
                      )
                      : null}
                    {allStandaloneModels.length === 0
                      ? (
                        <EmptyState
                          family="model-services"
                          icon="models-read"
                          presentation="compact"
                          state="empty"
                          title={effectiveProvider?.startup
                            ? modelStartupLabel(effectiveProvider.startup, locale)
                            : copy.emptyModels}
                        />
                      )
                      : visibleModels.length === 0 && hiddenModels.length === 0
                      ? (
                        <EmptyState
                          family="model-services"
                          icon="models-read"
                          presentation="compact"
                          state="search"
                          title={copy.noMatches}
                        />
                      )
                      : (
                        <>
                          {visibleModels.length === 0 && hiddenModels.length > 0 && !showHiddenEffective
                            ? <p className="cxms-hidden-empty">{copy.allModelsHidden}</p>
                            : null}
                          <ul
                            className="cxms-model-list"
                            aria-label={`${displayTitle} · ${copy.models}`}
                            hidden={visibleModels.length === 0 && !showHiddenEffective}
                          >
                            {[
                              ...visibleModels.slice(0, rows.limit).map(item => ({ item, isHidden: false })),
                              ...(showHiddenEffective ? hiddenModels.map(item => ({ item, isHidden: true })) : []),
                            ].map(({ item, isHidden }) => {
                              const isDefault = effectiveDefaultModelId !== undefined
                                && effectiveDefaultModelId === item.id
                              const isPinned = pinnedSet.has(item.id)
                              const isFavorite = favoriteSet.has(item.id)
                              const showSlug = item.label.toLocaleLowerCase() !== item.id.toLocaleLowerCase()
                              const visibleGroup = computeVisibleModelGroup(
                                item.group,
                                { providerId, title: displayTitle },
                                allStandaloneModels,
                              )
                              return (
                                <li
                                  key={item.id}
                                  data-model-id={item.id}
                                  data-default={isDefault ? 'true' : undefined}
                                  data-pinned={isPinned ? 'true' : undefined}
                                  data-favorite={isFavorite ? 'true' : undefined}
                                  data-hidden={isHidden ? 'true' : undefined}
                                >
                                  <span className="cxms-model-icon-box" aria-hidden="true">
                                    <ModelBrandIcon
                                      brand={item.selectorBrand ?? inferModelBrand(item.id, item.label)}
                                      kind="model"
                                    />
                                  </span>
                                  <span className="cxms-model-identity">
                                    <strong>{item.label}</strong>
                                  </span>
                                  <span className="cxms-model-meta">
                                    {showSlug ? <span className="cxms-model-slug">{item.id}</span> : null}
                                    <ModelRowStateBadges
                                      isDefault={isDefault}
                                      isPinned={isPinned}
                                      isFavorite={isFavorite}
                                      isHidden={isHidden}
                                      locale={locale}
                                    />
                                    {visibleGroup ? <small className="cxms-model-group">{visibleGroup}</small> : null}
                                  </span>
                                  <ModelRowActions
                                    modelId={item.id}
                                    locale={locale}
                                    className="cxms-model-actions"
                                    isDefault={isDefault}
                                    isPinned={isPinned}
                                    isFavorite={isFavorite}
                                    isHidden={isHidden}
                                    showPreferenceActions={modelPreferences.available}
                                    disabled={!providerModelPreferences.canMutate || providerModelPreferences.saving}
                                    onSetDefault={() => {
                                      if (!isDefault || prefs?.defaultModelId !== item.id) {
                                        void providerModelPreferences.setDefault(item.id)
                                      }
                                    }}
                                    onTogglePin={() => void providerModelPreferences.togglePin(item.id)}
                                    onToggleFavorite={() => void providerModelPreferences.toggleFavorite(item.id)}
                                    onToggleHide={() => void providerModelPreferences.toggleHide(item.id)}
                                  />
                                </li>
                              )
                            })}
                            {rows.sentinel
                              ? <li ref={rows.sentinel} className="cxms-list-sentinel" aria-hidden="true" />
                              : null}
                          </ul>
                          <HiddenModelsToggle
                            hiddenCount={hiddenModels.length}
                            expanded={showHiddenEffective}
                            onToggle={() => setShowHidden(current => !current)}
                            locale={locale}
                          />
                        </>
                      )}
                  </section>
                )}
            </div>
          )}
      </section>
    </div>
  )
}

export function ModelServiceDetailPage({
  model,
  router,
  providerId,
  locale,
  headerActionsSeat,
}: {
  readonly model: ManagerModel
  readonly router: ManagerRouter
  readonly providerId: string
  readonly locale: string
  readonly headerActionsSeat?: HTMLElement | null | undefined
}) {
  const registry = model.modelProviders
  const state = useSyncExternalStore(registry?.subscribe ?? noop, registry?.snapshot ?? (() => emptyProviders))
  const client = registry?.management
  const catalog = useSyncExternalStore(client?.subscribe ?? noop, client?.snapshot ?? (() => emptyCatalog))
  const [fallbackToDefault, setFallbackToDefault] = useState(false)

  useEffect(() => {
    setFallbackToDefault(false)
  }, [providerId])

  useEffect(() => {
    void registry?.refresh()
  }, [registry, providerId])

  const provider = state.providers.find(item => item.providerId === providerId)
  const view = catalog.views.find(item => item.providerId === providerId)

  if (!fallbackToDefault && provider?.pluginId && provider.detailRoute && model.mountModelProviderDetail) {
    return (
      <PluginModelProviderDetail
        model={model}
        router={router}
        owner={provider.pluginId}
        detailRoute={provider.detailRoute}
        locale={locale}
        headerActionsSeat={headerActionsSeat}
        onFallback={() => setFallbackToDefault(true)}
      />
    )
  }

  return (
    <DefaultModelServiceDetail
      providerId={providerId}
      provider={provider}
      view={view}
      model={model}
      router={router}
      locale={locale}
    />
  )
}

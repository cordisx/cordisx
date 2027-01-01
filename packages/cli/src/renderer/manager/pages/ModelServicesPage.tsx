import { EmptyStateIllustrationStyles } from '../../host-ui/EmptyStateIllustration.js'
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Checkbox } from 'tdesign-react/es/checkbox/index.js'
import type { ModelProviderRegistry, ModelProviderSnapshot } from '../../model-providers.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { HostMenuSurface } from '../../host-ui/HostMenu.js'
import { MoreMenu } from '../../host-ui/MoreMenu.js'
import { ManagerBrowseSearch } from '../components/ManagerBrowseSearch.js'
import { ProviderAction } from '../../model-provider-actions.js'
import { modelProviderCopy } from '../../model-provider-copy.js'
import css from '../../model-providers.css?inline'
import pageCss from './model-services.css?inline'
import catalogCss from './model-catalog/model-catalog.css?inline'
import editorCss from './model-catalog/model-service-editor.css?inline'
import detailCss from './model-service-detail.css?inline'
import devicesCss from './model-catalog/model-service-devices.css?inline'
import { CatalogFilterMenu } from './model-catalog/CatalogFilterMenu.js'
import {
  ActiveDeviceFilterChip,
  ModelServiceDeviceFilterMenu,
  ServiceDeviceBadges,
} from './model-catalog/ModelServiceDeviceFilter.js'
import {
  readPersistedModelServicesDeviceFilter,
  useMeshModelServices,
  writePersistedModelServicesDeviceFilter,
} from './model-catalog/useMeshModelServices.js'
import {
  CatalogBinding,
  catalogBindingMatches,
  type CatalogFilter,
  catalogMatchingRows,
  catalogQuery,
} from './model-catalog/CatalogBinding.js'
import { managerCopy } from '../../ui-copy.js'
import type { CatalogClientState } from '../../model-catalog-client.js'
import { modelStartupLabel } from '../../model-startup-status.js'
import { startupPageActionAvailable } from '../../model-startup-store.js'
import { useModelTransfer } from './model-catalog/useModelTransfer.js'
import { ServiceEditorSubPage } from './model-catalog/SharedModelServices.js'
import {
  RuntimeSubscriptionRow,
  RuntimeSubscriptionsSection,
  useProviderQuotas,
  useRuntimeProfiles,
} from './model-catalog/RuntimeSubscriptionsSection.js'
import {
  clearSavedModelServicesOrder,
  readSavedModelServicesOrder,
  writeSavedModelServicesOrder,
} from './model-catalog/model-services-order.js'
import { SortableModelServicesList } from './model-catalog/SortableModelServiceItem.js'
import { isUnauthenticatedRuntimeGroup } from '../components/quota-client-cache.js'
import { RegisterRuntimeProfileDialog } from './model-catalog/RegisterRuntimeProfileDialog.js'
import {
  resolveRuntimeSubscriptionModels,
  RuntimeSubscriptionDetailPage,
} from './model-catalog/RuntimeSubscriptionDetailPage.js'
import {
  aggregateRuntimeProfiles,
  formatRuntimeCardTitle,
  parseSubscriptionDeepLink,
} from '../components/quota-format.js'
import { useManagerPermissions } from '../model/rbac-client.js'
import type { RuntimeProfileSummary } from '../../../quota/types.js'
import { useSharedModelServicesController } from './model-catalog/useSharedModelServices.js'
import { resolveModelPreferencesClient, useModelPreferences } from './model-catalog/useModelPreferences.js'
import { useManagerModelDefaultPreferences } from '../model/model-default-preferences.js'
import { sharedServiceToProviderSnapshot, UnifiedProviderCard } from './model-catalog/UnifiedProviderCards.js'
import {
  type ModelServicesSecondaryPage,
  modelServicesSecondaryPage,
  ModelTransferPage,
} from './model-catalog/ModelTransferPages.js'

const empty: ModelProviderSnapshot = { providers: [], entries: [], loading: false }
const noop = () => () => {}
const emptyCatalog: CatalogClientState = { epoch: '', sequence: 0, views: [], connected: false, loading: false }

export function ModelServicesPage({
  registry,
  locale,
  onCreate,
  onOpenModelDefaults,
  onOpenProviderDetail,
  onSecondaryPageChange,
}: {
  readonly registry: ModelProviderRegistry | undefined
  readonly locale: string
  readonly onCreate?: (() => void) | undefined
  readonly onOpenModelDefaults?: (() => void) | undefined
  readonly onOpenProviderDetail?: ((providerId: string) => void) | undefined
  readonly onSecondaryPageChange?: (page: ModelServicesSecondaryPage | undefined) => void
}) {
  const state = useSyncExternalStore(registry?.subscribe ?? noop, registry?.snapshot ?? (() => empty))
  const client = registry?.management
  const sharedClient = registry?.standaloneModelServices ?? client
  const catalog = useSyncExternalStore(client?.subscribe ?? noop, client?.snapshot ?? (() => emptyCatalog))
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<ReadonlySet<CatalogFilter>>(() => new Set(['selectable']))
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() =>
    typeof window !== 'undefined' ? readPersistedModelServicesDeviceFilter(window) : 'all'
  )
  const changeSelectedDevice = (next: string) => {
    setSelectedDeviceId(next)
    writePersistedModelServicesDeviceFilter(typeof window !== 'undefined' ? window : null, next)
  }
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [sharedAvailable, setSharedAvailable] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [registerDialogOpen, setRegisterDialogOpen] = useState(false)
  const [runtimeRefreshToken, setRuntimeRefreshToken] = useState(0)
  const [runtimeProfiles, setRuntimeProfiles] = useState<readonly RuntimeProfileSummary[]>([])
  const [savedOrder, setSavedOrder] = useState<readonly string[]>(() =>
    typeof window !== 'undefined' ? readSavedModelServicesOrder(window) : []
  )
  const [selectedRuntimeProfile, setSelectedRuntimeProfile] = useState<RuntimeProfileSummary | undefined>(undefined)
  const [selectedGroupedProfiles, setSelectedGroupedProfiles] = useState<readonly RuntimeProfileSummary[]>([])
  const [detailHeaderActions, setDetailHeaderActions] = useState<ReactNode>(undefined)
  const [deepLinkKey, setDeepLinkKey] = useState<string | undefined>(() => {
    if (typeof window === 'undefined') return undefined
    const parsed = parseSubscriptionDeepLink(window.location.search)
    return parsed ? `${parsed.runtime}:${parsed.profileId}` : undefined
  })
  const closeRuntimeProfile = () => {
    setSelectedRuntimeProfile(undefined)
    setSelectedGroupedProfiles([])
    setDetailHeaderActions(undefined)
    setDeepLinkKey(undefined)
    if (typeof window === 'undefined' || !window.location.search) return
    const params = new URLSearchParams(window.location.search)
    if (!params.has('subscription')) return
    params.delete('subscription')
    const qs = params.toString()
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`,
    )
  }
  useEffect(() => {
    if (typeof window === 'undefined') return
    const syncFromLocation = () => {
      const parsed = parseSubscriptionDeepLink(window.location.search)
      const nextKey = parsed ? `${parsed.runtime}:${parsed.profileId}` : undefined
      setDeepLinkKey(nextKey)
      if (!nextKey) setSelectedRuntimeProfile(undefined)
    }
    window.addEventListener('popstate', syncFromLocation)
    return () => window.removeEventListener('popstate', syncFromLocation)
  }, [])
  useEffect(() => {
    if (!deepLinkKey || runtimeProfiles.length === 0) return
    const matched = runtimeProfiles.find(profile => `${profile.runtime}:${profile.id}` === deepLinkKey)
    if (!matched) return
    setSelectedRuntimeProfile(matched)
    const group = aggregateRuntimeProfiles(runtimeProfiles).find(g =>
      g.profiles.some(p => p.id === matched.id && p.runtime === matched.runtime)
    )
    setSelectedGroupedProfiles(group?.profiles ?? [matched])
  }, [deepLinkKey, runtimeProfiles])
  const addAnchorRef = useRef<HTMLSpanElement>(null)
  const addTriggerRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(typeof window !== 'undefined' ? window : null)
  const canManageRuntimeProfiles = policy.can('host.models.manage')
  const shared = useSharedModelServicesController({
    client: sharedClient,
    locale,
    reconcile: registry?.standaloneModelServices !== undefined || client?.modelServicesWritable === false,
    onAvailabilityChange: setSharedAvailable,
    onMutated: () => {
      void registry?.refresh()
      void client?.refresh()
    },
  })
  const sharedById = useMemo(() => new Map(shared.services.map(item => [item.id, item])), [shared.services])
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
  const providerModelPreferencesFor = (providerId: string) => {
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
  }
  useEffect(() => {
    if (!modelPreferences.error) return
    const timer = setTimeout(() => modelPreferences.clearError(), 5_000)
    return () => clearTimeout(timer)
  }, [modelPreferences.clearError, modelPreferences.error])
  const transfer = useModelTransfer(client, locale, () => {
    setFilters(new Set())
    void registry?.refresh()
  })
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const zh = locale.startsWith('zh')
  const runtimeState = useRuntimeProfiles({
    view: typeof window !== 'undefined' ? window : null,
    refreshToken: runtimeRefreshToken,
    onProfilesLoaded: setRuntimeProfiles,
    zh,
  })
  const providerQuotas = useProviderQuotas({
    view: typeof window !== 'undefined' ? window : null,
    refreshToken: runtimeRefreshToken,
  })
  const meshServices = useMeshModelServices({
    view: typeof window !== 'undefined' ? window : null,
    refreshToken: runtimeRefreshToken,
  })
  const aggregatedRuntimeGroups = useMemo(
    () => aggregateRuntimeProfiles(runtimeState.displayProfiles),
    [runtimeState.displayProfiles],
  )
  const activeRuntimeGroups = useMemo(
    () =>
      aggregatedRuntimeGroups.filter(
        group =>
          !isUnauthenticatedRuntimeGroup(group)
          && meshServices.matchesDevice(group.primary.runtime, selectedDeviceId),
      ),
    [aggregatedRuntimeGroups, meshServices.matchesDevice, selectedDeviceId],
  )
  const unauthenticatedRuntimeGroups = useMemo(
    () => aggregatedRuntimeGroups.filter(isUnauthenticatedRuntimeGroup),
    [aggregatedRuntimeGroups],
  )
  const editingSubPage = !transfer.exporting && shared.editing !== undefined
  const detailRuntimeSubPage = !transfer.exporting && !editingSubPage && selectedRuntimeProfile !== undefined
  const liveSelectedRuntimeProfile = useMemo(() => {
    if (!selectedRuntimeProfile) return undefined
    return runtimeState.displayProfiles.find(
      p => p.runtime === selectedRuntimeProfile.runtime && p.id === selectedRuntimeProfile.id,
    ) ?? selectedRuntimeProfile
  }, [runtimeState.displayProfiles, selectedRuntimeProfile])
  const liveSelectedGroupedProfiles = useMemo(() => {
    if (!liveSelectedRuntimeProfile) return []
    const matchedGroup = aggregatedRuntimeGroups.find(g =>
      g.profiles.some(p => p.runtime === liveSelectedRuntimeProfile.runtime && p.id === liveSelectedRuntimeProfile.id)
    )
    return matchedGroup?.profiles ?? selectedGroupedProfiles
  }, [aggregatedRuntimeGroups, liveSelectedRuntimeProfile, selectedGroupedProfiles])
  const secondaryPage: ModelServicesSecondaryPage | undefined = modelServicesSecondaryPage(transfer, locale)
    ?? (editingSubPage
      ? {
        id: shared.editing!.id === undefined ? 'shared-service-create' : 'shared-service-edit',
        title: shared.editing!.id === undefined
          ? t('catalog.sharedServiceAdd')
          : zh
          ? `编辑服务 · ${shared.editingService?.displayName ?? shared.editing!.id}`
          : `Edit service · ${shared.editingService?.displayName ?? shared.editing!.id}`,
        back: () => shared.changeEditing(undefined),
      }
      : detailRuntimeSubPage
      ? {
        id: 'runtime-subscription-detail',
        title: formatRuntimeCardTitle(liveSelectedRuntimeProfile!),
        back: closeRuntimeProfile,
        ...(detailHeaderActions ? { actions: detailHeaderActions } : {}),
      }
      : undefined)
  const secondaryPageRef = useRef(secondaryPage)
  secondaryPageRef.current = secondaryPage
  useEffect(() => {
    onSecondaryPageChange?.(secondaryPageRef.current)
    return () => onSecondaryPageChange?.(undefined)
  }, [onSecondaryPageChange, secondaryPage?.id, secondaryPage?.title, detailHeaderActions])
  const copy = modelProviderCopy(locale)
  useEffect(() => {
    void registry?.refresh()
  }, [registry])
  const normalized = catalogQuery(query)
  const managementState = !client ? 'no-channel' : catalog.loading && !catalog.epoch
    ? 'loading'
    : catalog.connected
    ? 'ready'
    : 'disconnected'
  const managedIds = new Set(catalog.views.map(view => view.providerId))
  const providers = state.providers.flatMap(provider => {
    if (managedIds.has(provider.providerId)) return []
    if (!meshServices.matchesDevice(provider.providerId, selectedDeviceId)) return []
    const sharedService = sharedById.get(provider.providerId)
    const effectiveTitle = sharedService?.displayName ?? provider.title
    const matchesProvider = catalogQuery(`${provider.providerId} ${effectiveTitle}`).includes(normalized)
    const models = filters.size === 0 || filters.has('selectable')
      ? provider.models.filter(model =>
        matchesProvider || catalogQuery(`${model.id} ${model.label}`).includes(normalized)
      )
      : []
    return [{ provider: { ...provider, title: effectiveTitle, models }, sourceModelCount: provider.models.length }]
  })
  const renderedIds = new Set([
    ...catalog.views.map(view => view.providerId),
    ...state.providers.map(provider => provider.providerId),
  ])
  const standaloneSharedCards = shared.services.flatMap(service => {
    if (renderedIds.has(service.id)) return []
    if (!meshServices.matchesDevice(service.id, selectedDeviceId)) return []
    const matchesService = catalogQuery(`${service.id} ${service.displayName} ${service.baseUrl}`).includes(normalized)
    const snap = sharedServiceToProviderSnapshot(service, normalized, matchesService)
    const models = filters.size === 0 || filters.has('selectable') ? snap.provider.models : []
    return [{ service, provider: { ...snap.provider, models }, sourceModelCount: snap.sourceModelCount }]
  })

  const transferableModelIds = (view: CatalogClientState['views'][number]) =>
    view.rows.filter(row =>
      row.present && !row.provenance.some(value => value === 'script' || value === 'script-supplement')
    ).map(row => row.id)
  const exportableViews = catalog.views.filter(view =>
    view.sourceKind !== 'plugin' && view.transferAvailable && transferableModelIds(view).length > 0
  )
  const views = (transfer.exporting
    ? exportableViews.filter(view =>
      normalized === '' || catalogBindingMatches(view, normalized)
      || catalogMatchingRows(view, normalized, filters).length > 0
    )
    : catalog.views).filter(view => meshServices.matchesDevice(view.providerId, selectedDeviceId))
  const selectedExports = exportableViews.flatMap(view =>
    transfer.selected.has(view.bindingRef)
      ? [{ bindingRef: view.bindingRef, modelIds: transferableModelIds(view) }]
      : []
  )
  const visibleExportRefs = views.map(view => view.bindingRef)
  const visibleSelectedCount = visibleExportRefs.filter(ref => transfer.selected.has(ref)).length
  const allVisibleSelected = visibleExportRefs.length > 0 && visibleSelectedCount === visibleExportRefs.length
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected
  const loading = state.loading || catalog.loading || Boolean(state.startup && !state.startup.snapshot)
  const refreshing = loading || state.refreshing === true || catalog.refreshing === true
  const unavailable = !registry || !client && !state.startup && !registry.hasLiveSource() && !sharedAvailable
  const failed = Boolean(state.error) || Boolean(client && !catalog.connected && !catalog.loading)
  const canAddSharedService = shared.available && shared.canMutate && !transfer.exporting
  const canCreate = Boolean(onCreate && client && catalog.connected && catalog.canCreateConnection && !loading)
  const refresh = () => {
    void registry?.refresh()
    void client?.refresh()
    void shared.reload()
    void modelPreferences.reload()
    void meshServices.reload()
    setRuntimeRefreshToken(v => v + 1)
  }
  const noConnections = state.providers.length === 0 && catalog.views.length === 0 && shared.services.length === 0
  const showCatalogState = shared.editing === undefined
    && (registry?.standaloneModelServices === undefined || !sharedAvailable || !noConnections)
  const hidePlaceholderRuntimes = noConnections && showCatalogState && runtimeState.isPlaceholder
  const filtering = filters.size !== 1 || !filters.has('selectable')
  const noMatches = normalized.length > 0
    && !providers.some(({ provider }) =>
      catalogQuery(`${provider.providerId} ${provider.title}`).includes(normalized) || provider.models.length > 0
    )
    && !standaloneSharedCards.some(({ service, provider }) =>
      catalogQuery(`${service.id} ${service.displayName} ${service.baseUrl}`).includes(normalized)
      || provider.models.length > 0
    )
    && !views.some(view =>
      catalogBindingMatches(view, normalized) || catalogMatchingRows(view, normalized, filters).length > 0
    )
  const noFilterMatches = !normalized && filtering && !noConnections
    && providers.every(({ provider }) => provider.models.length === 0)
    && standaloneSharedCards.every(({ provider }) => provider.models.length === 0)
    && views.every(view => catalogMatchingRows(view, normalized, filters).length === 0)
  const clearSearch = () => {
    setQuery('')
    setFilters(new Set())
  }
  const setProviderExpanded = (key: string, open: boolean) => {
    setExpanded(current => {
      const next = new Set(current)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  }
  const openAddService = () => {
    if (shared.okState && shared.canMutate) {
      shared.changeEditing({ base: shared.okState })
    } else if (canCreate) {
      onCreate?.()
    }
  }
  const addServiceLabel = zh ? '添加模型服务' : 'Add model service'

  return (
    <div
      className="cxms-transfer-page-host cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
    >
      <section
        className="cxr-page cxmp-management"
        data-catalog-management={managementState}
        data-exporting={transfer.exporting}
        hidden={secondaryPage !== undefined}
      >
        <EmptyStateIllustrationStyles />
        <style>{`${css}\n${pageCss}\n${catalogCss}\n${editorCss}\n${detailCss}\n${devicesCss}`}</style>
        <ManagerBrowseSearch
          kind="model-services"
          locale={locale}
          value={query}
          onChange={setQuery}
          actions={
            <>
              {meshServices.hasMeshDevices
                ? (
                  <ModelServiceDeviceFilterMenu
                    devices={meshServices.devices}
                    selectedDeviceId={selectedDeviceId}
                    onSelectDevice={changeSelectedDevice}
                    zh={zh}
                  />
                )
                : null}
              <CatalogFilterMenu
                label={t('catalog.filter')}
                filters={filters}
                disabled={!client}
                copy={value => t(`catalog.${value}`)}
                onChange={setFilters}
              />
              {onOpenModelDefaults
                ? (
                  <IconButton
                    tag="button"
                    icon="configuration"
                    label={zh ? '默认模型偏好' : 'Default model preferences'}
                    data-open-model-defaults="true"
                    onClick={onOpenModelDefaults}
                  />
                )
                : null}
              {catalog.canCreateConnection && client && onCreate && !shared.available
                ? (
                  <IconButton
                    tag="button"
                    icon="add"
                    label={t('catalog.addConnection')}
                    disabled={!catalog.connected || refreshing}
                    onClick={() => onCreate?.()}
                  />
                )
                : null}
              <MoreMenu
                label={t('catalog.more')}
                items={[
                  {
                    id: 'refresh',
                    label: copy.refresh,
                    icon: 'reload-plugin',
                    disabled: !registry || refreshing,
                    onSelect: refresh,
                  },
                  {
                    id: 'environment',
                    label: zh ? '环境变量' : 'Environment variables',
                    icon: 'configuration',
                    disabled: !client || !catalog.connected || transfer.busy || transfer.exporting,
                    onSelect: () => void transfer.openEnvironment(),
                  },
                  {
                    id: 'import',
                    label: zh ? '从剪贴板导入' : 'Import from clipboard',
                    icon: 'add',
                    disabled: !client || !catalog.connected || transfer.busy || transfer.exporting,
                    onSelect: () => void transfer.importClipboard(),
                  },
                  {
                    id: 'export',
                    label: zh ? '导出模型配置' : 'Export model configuration',
                    icon: 'copy',
                    disabled: !client || !catalog.connected || transfer.busy || transfer.exporting
                      || exportableViews.length === 0,
                    onSelect: transfer.begin,
                  },
                  {
                    id: 'reset-order',
                    label: zh ? '重置排序' : 'Reset order',
                    icon: 'reload-plugin',
                    disabled: savedOrder.length === 0,
                    onSelect: () => {
                      setSavedOrder([])
                      clearSavedModelServicesOrder(typeof window !== 'undefined' ? window : null)
                    },
                  },
                ]}
              />
            </>
          }
          trailing={!transfer.exporting
              && ((shared.available && sharedClient?.modelServicesWritable !== false) || canCreate
                || canManageRuntimeProfiles)
            ? (
              <span ref={addAnchorRef} className="cxms-shared-header cxms-toolbar-add">
                <IconButton
                  ref={addTriggerRef}
                  tag="button"
                  className="cxms-add-service-button"
                  icon="add"
                  label={zh ? '添加' : 'Add'}
                  data-model-services-add-trigger="true"
                  aria-haspopup="menu"
                  aria-expanded={addMenuOpen}
                  onClick={() => setAddMenuOpen(open => !open)}
                />
                <HostMenuSurface
                  open={addMenuOpen}
                  label={zh ? '添加' : 'Add'}
                  anchorRef={addAnchorRef}
                  returnFocusRef={addTriggerRef}
                  align="end"
                  className="cxmp-filter-menu"
                  onClose={() => setAddMenuOpen(false)}
                >
                  <button
                    type="button"
                    className="cxmp-filter-menu-item"
                    role="menuitem"
                    data-menu-initial="true"
                    data-add-menu-service="true"
                    disabled={(!canAddSharedService && !canCreate) || shared.editing !== undefined}
                    onClick={() => {
                      setAddMenuOpen(false)
                      openAddService()
                    }}
                  >
                    <HostIcon token="models-read" />
                    <span>{addServiceLabel}</span>
                  </button>
                  {canManageRuntimeProfiles
                    ? (
                      <button
                        type="button"
                        className="cxmp-filter-menu-item"
                        role="menuitem"
                        data-add-menu-runtime-account="true"
                        onClick={() => {
                          setAddMenuOpen(false)
                          setRegisterDialogOpen(true)
                        }}
                      >
                        <HostIcon token="runtime" />
                        <span>{zh ? '注册运行时账号' : 'Register runtime account'}</span>
                      </button>
                    )
                    : null}
                </HostMenuSurface>
              </span>
            )
            : null}
        />
        {meshServices.hasMeshDevices && selectedDeviceId !== 'all'
          ? (
            <ActiveDeviceFilterChip
              devices={meshServices.devices}
              selectedDeviceId={selectedDeviceId}
              onClear={() => changeSelectedDevice('all')}
              zh={zh}
            />
          )
          : null}
        {transfer.exporting
          ? (
            <div
              className="cxms-export-toolbar"
              role="group"
              aria-label={zh ? '导出模型' : 'Export models'}
            >
              <Checkbox
                className="cxms-export-select-all"
                aria-label={zh ? '选择全部可见模型服务' : 'Select all visible model services'}
                checked={allVisibleSelected}
                indeterminate={someVisibleSelected}
                disabled={visibleExportRefs.length === 0 || transfer.busy}
                onChange={() => transfer.setProviders(visibleExportRefs, !allVisibleSelected)}
              />
              <span className="cxms-export-count">
                {zh
                  ? `已选 ${transfer.selectedCount} 个模型服务`
                  : `${transfer.selectedCount} model services selected`}
              </span>
              <IconButton
                tag="button"
                icon="copy"
                label={zh ? '复制所选模型服务配置' : 'Copy selected model service configuration'}
                disabled={!transfer.selectedCount || transfer.busy}
                loading={transfer.busy}
                onClick={() => void transfer.finish(selectedExports)}
              />
              <IconButton
                tag="button"
                icon="close"
                label={zh ? '退出导出选择' : 'Exit export selection'}
                disabled={transfer.busy}
                onClick={transfer.cancel}
              />
            </div>
          )
          : null}
        <div
          className="cxmp-results"
          aria-busy={refreshing}
          data-empty-layout={noConnections && shared.editing === undefined ? 'hero' : undefined}
        >
          {!transfer.exporting && shared.readUnavailable && shared.available
            ? (
              <div role="status" className="cxms-shared-notice cxms-inline-banner">
                <span>{t('catalog.sharedServiceReadUnavailable')}</span>
                <Button tag="button" size="small" variant="text" onClick={() => void shared.reload()}>
                  {t('catalog.sharedServiceRetryRead')}
                </Button>
              </div>
            )
            : null}
          {!transfer.exporting && shared.notice !== undefined
            ? <p role="status" className="cxms-shared-notice cxms-inline-banner">{shared.notice}</p>
            : null}
          {transfer.exporting || state.entries.length === 0
            ? null
            : (
              <section className="cxms-actions" aria-label={copy.providers}>
                {state.entries.map(({ key, entry }) => (
                  <ProviderAction
                    key={key}
                    entry={entry}
                    failed={copy.actionFailed}
                    available={startupPageActionAvailable(state.startup, key, entry.id)}
                    refresh={() => registry!.refresh()}
                  />
                ))}
              </section>
            )}
          {showCatalogState && !noConnections && !loading && (failed || unavailable)
            ? (
              <EmptyState
                family="model-services"
                icon="models-read"
                presentation="compact"
                state={failed ? 'error' : 'unavailable'}
                title={t(failed ? 'empty.modelsFailed' : 'empty.modelsUnavailable')}
                description={t('empty.retryHelp')}
                action={registry ? { label: copy.refresh, onClick: refresh } : undefined}
              />
            )
            : null}
          {(() => {
            const unified = !transfer.exporting
            const canReorder = unified && !normalized && shared.editing === undefined
            const renderView = (view: CatalogClientState['views'][number]) => {
              const sharedService = sharedById.get(view.providerId)
              return (
                <CatalogBinding
                  key={view.bindingRef}
                  view={view}
                  client={client!}
                  provider={state.providers.find(provider => provider.providerId === view.providerId)}
                  sharedService={sharedService}
                  canMutateShared={shared.canMutate}
                  editingLocked={shared.editing !== undefined}
                  onEditShared={sharedService && shared.okState
                    ? () => shared.changeEditing({ id: sharedService.id, base: shared.okState! })
                    : undefined}
                  onDeleteShared={sharedService ? () => void shared.removeOne(sharedService.id) : undefined}
                  onOpenDetail={onOpenProviderDetail ? () => onOpenProviderDetail(view.providerId) : undefined}
                  locale={locale}
                  query={normalized}
                  filters={filters}
                  connected={catalog.connected}
                  startupState={state.startup}
                  expanded={normalized.length > 0 || expanded.has(view.bindingRef)}
                  onExpandedChange={open => {
                    if (!normalized) setProviderExpanded(view.bindingRef, open)
                  }}
                  modelPreferences={providerModelPreferencesFor(view.providerId)}
                  quota={providerQuotas.get(view.providerId)}
                  deviceBadge={
                    <ServiceDeviceBadges
                      summary={meshServices.getServiceSummary(view.providerId)}
                      hasMeshDevices={meshServices.hasMeshDevices}
                      zh={zh}
                    />
                  }
                  {...(transfer.exporting
                    ? {
                      exportSelection: {
                        selected: transfer.selected.has(view.bindingRef),
                        disabled: transferableModelIds(view).length === 0,
                        toggle: () => transfer.toggleProvider(view.bindingRef),
                      },
                    }
                    : {
                      onShare: (id: string) => transfer.shareModel(view.bindingRef, id),
                      onShareProvider: () => void transfer.shareProvider(view.bindingRef, transferableModelIds(view)),
                    })}
                />
              )
            }
            const renderProvider = ({ provider, sourceModelCount }: (typeof providers)[number]) => {
              const sharedService = sharedById.get(provider.providerId)
              return (
                <UnifiedProviderCard
                  key={provider.providerId}
                  provider={provider}
                  sharedService={sharedService}
                  sourceModelCount={sourceModelCount}
                  modelsLabel={copy.models}
                  bindingState={catalog.connected ? 'unbound' : managementState}
                  startupState={state.startup}
                  locale={locale}
                  canMutateShared={shared.canMutate}
                  editingLocked={shared.editing !== undefined}
                  onEditShared={sharedService && shared.okState
                    ? () => shared.changeEditing({ id: sharedService.id, base: shared.okState! })
                    : undefined}
                  onDeleteShared={sharedService ? () => void shared.removeOne(sharedService.id) : undefined}
                  onOpenDetail={onOpenProviderDetail ? () => onOpenProviderDetail(provider.providerId) : undefined}
                  emptyLabel={provider.startup
                    ? modelStartupLabel(provider.startup, locale)
                    : state.loading
                    ? copy.loading
                    : state.error
                    ? copy.loadFailed
                    : sourceModelCount === 0
                    ? copy.emptyModels
                    : normalized
                    ? copy.noMatches
                    : filters.has('selectable')
                    ? t('catalog.noSelectableModels')
                    : copy.noMatches}
                  expanded={normalized.length > 0 || expanded.has(provider.providerId)}
                  onExpandedChange={open => {
                    if (!normalized) setProviderExpanded(provider.providerId, open)
                  }}
                  resetKey={`${normalized}:${[...filters].sort().join(',')}`}
                  modelPreferences={providerModelPreferencesFor(provider.providerId)}
                  searching={normalized.length > 0}
                  quota={providerQuotas.get(provider.providerId)}
                  deviceBadge={
                    <ServiceDeviceBadges
                      summary={meshServices.getServiceSummary(provider.providerId)}
                      hasMeshDevices={meshServices.hasMeshDevices}
                      zh={zh}
                    />
                  }
                />
              )
            }
            const renderShared = ({ service, provider, sourceModelCount }: (typeof standaloneSharedCards)[number]) => (
              <UnifiedProviderCard
                key={`shared:${service.id}`}
                provider={provider}
                sharedService={service}
                sourceModelCount={sourceModelCount}
                modelsLabel={copy.models}
                bindingState={managementState}
                startupState={state.startup}
                locale={locale}
                canMutateShared={shared.canMutate}
                editingLocked={shared.editing !== undefined}
                onEditShared={shared.okState
                  ? () => shared.changeEditing({ id: service.id, base: shared.okState! })
                  : undefined}
                onDeleteShared={() => void shared.removeOne(service.id)}
                onOpenDetail={onOpenProviderDetail ? () => onOpenProviderDetail(service.id) : undefined}
                emptyLabel={sourceModelCount === 0 ? copy.emptyModels : copy.noMatches}
                expanded={normalized.length > 0 || expanded.has(`shared:${service.id}`)}
                onExpandedChange={open => {
                  if (!normalized) setProviderExpanded(`shared:${service.id}`, open)
                }}
                resetKey={`${normalized}:${[...filters].sort().join(',')}`}
                modelPreferences={providerModelPreferencesFor(service.id)}
                searching={normalized.length > 0}
                quota={providerQuotas.get(service.id)}
                deviceBadge={
                  <ServiceDeviceBadges
                    summary={meshServices.getServiceSummary(service.id)}
                    hasMeshDevices={meshServices.hasMeshDevices}
                    zh={zh}
                  />
                }
              />
            )
            if (!unified) {
              return (
                <>
                  {client ? views.map(renderView) : null}
                  {transfer.exporting ? null : providers.map(renderProvider)}
                  {transfer.exporting ? null : standaloneSharedCards.map(renderShared)}
                </>
              )
            }
            const isGuestReadOnly = (typeof window !== 'undefined'
              ? (window as { __cordisxSessionPrincipalV1?: { mode?: string } }).__cordisxSessionPrincipalV1?.mode
              : undefined) === 'guest-readonly'
            const items: Array<{ readonly orderKey: string; readonly node: ReactNode }> = [
              ...(!isGuestReadOnly && !hidePlaceholderRuntimes
                ? activeRuntimeGroups.map(group => ({
                  orderKey: `runtime:${group.key}`,
                  node: (
                    <RuntimeSubscriptionRow
                      group={group}
                      isPlaceholder={runtimeState.isPlaceholder}
                      canManage={canManageRuntimeProfiles}
                      zh={zh}
                      deviceBadge={
                        <ServiceDeviceBadges
                          summary={meshServices.getServiceSummary(group.primary.runtime)}
                          hasMeshDevices={meshServices.hasMeshDevices}
                          zh={zh}
                        />
                      }
                      onSelectProfile={(profile, grouped) => {
                        setSelectedRuntimeProfile(profile)
                        setSelectedGroupedProfiles(grouped)
                      }}
                    />
                  ),
                }))
                : []),
              ...(client
                ? views.map(view => ({ orderKey: `provider:${view.providerId}`, node: renderView(view) }))
                : []),
              ...providers.map(entry => ({
                orderKey: `provider:${entry.provider.providerId}`,
                node: renderProvider(entry),
              })),
              ...standaloneSharedCards.map(entry => ({
                orderKey: `provider:${entry.service.id}`,
                node: renderShared(entry),
              })),
            ]
            return items.length > 0
              ? (
                <SortableModelServicesList
                  items={items}
                  savedOrder={savedOrder}
                  enabled={canReorder}
                  zh={zh}
                  onCommitOrder={next => {
                    setSavedOrder(next)
                    writeSavedModelServicesOrder(typeof window !== 'undefined' ? window : null, next)
                  }}
                />
              )
              : null
          })()}
          {transfer.exporting && views.length === 0
            ? <p className="cxr-empty">{zh ? '没有可导出的连接' : 'No exportable connections'}</p>
            : null}
          {!transfer.exporting && showCatalogState && (noConnections
              || (noMatches || noFilterMatches) && !loading && !failed)
            ? (
              <EmptyState
                family="model-services"
                icon="models-read"
                state={loading
                  ? 'loading'
                  : failed
                  ? 'error'
                  : unavailable
                  ? 'unavailable'
                  : noMatches || noFilterMatches
                  ? 'search'
                  : 'empty'}
                title={t(
                  loading
                    ? 'empty.modelsLoading'
                    : failed
                    ? 'empty.modelsFailed'
                    : unavailable
                    ? 'empty.modelsUnavailable'
                    : noMatches || noFilterMatches
                    ? 'empty.modelMatches'
                    : 'empty.models',
                )}
                description={t(
                  loading
                    ? 'empty.modelsLoadingHelp'
                    : failed || unavailable
                    ? 'empty.retryHelp'
                    : noMatches || noFilterMatches
                    ? 'empty.searchHelp'
                    : 'empty.modelsHelp',
                )}
                action={loading ? undefined : failed || unavailable
                  ? registry ? { label: copy.refresh, onClick: refresh } : undefined
                  : noMatches || noFilterMatches
                  ? { label: t(normalized ? 'empty.clearSearch' : 'empty.clearFilters'), onClick: clearSearch }
                  : canAddSharedService
                  ? { label: addServiceLabel, onClick: openAddService, disabled: refreshing, variant: 'primary' }
                  : canCreate
                  ? { label: t('catalog.addConnection'), onClick: onCreate!, disabled: refreshing, variant: 'primary' }
                  : undefined}
              />
            )
            : null}
          {!transfer.exporting && shared.editing === undefined && !hidePlaceholderRuntimes
              && unauthenticatedRuntimeGroups.length > 0
            ? (
              <RuntimeSubscriptionsSection
                locale={locale}
                placement="unauthenticated"
                ariaLabel={zh ? '未登录运行时' : 'Signed-out runtimes'}
                groups={unauthenticatedRuntimeGroups}
                loading={runtimeState.loading}
                isPlaceholder={false}
                onSelectProfile={(profile, grouped) => {
                  setSelectedRuntimeProfile(profile)
                  setSelectedGroupedProfiles(grouped)
                }}
              />
            )
            : null}
        </div>
      </section>
      {secondaryPage === undefined
        ? null
        : secondaryPage.id === 'shared-service-create' || secondaryPage.id === 'shared-service-edit'
        ? (
          <ServiceEditorSubPage
            key={shared.editing?.id ?? 'new'}
            service={shared.editingService}
            locale={locale}
            save={shared.saveOne}
            close={() => shared.changeEditing(undefined)}
            canSave={shared.canMutate}
            showHeaderBar={onSecondaryPageChange === undefined}
          />
        )
        : secondaryPage.id === 'runtime-subscription-detail' && liveSelectedRuntimeProfile
        ? (
          <RuntimeSubscriptionDetailPage
            profile={liveSelectedRuntimeProfile}
            groupedProfiles={liveSelectedGroupedProfiles}
            {...resolveRuntimeSubscriptionModels(liveSelectedRuntimeProfile.runtime, state.providers)}
            locale={locale}
            showHeaderBar={onSecondaryPageChange === undefined}
            onHeaderActionsChange={onSecondaryPageChange ? setDetailHeaderActions : undefined}
            onBack={closeRuntimeProfile}
            onDeleted={() => {
              closeRuntimeProfile()
              setRuntimeRefreshToken(t => t + 1)
            }}
            onMutated={() => setRuntimeRefreshToken(t => t + 1)}
          />
        )
        : <ModelTransferPage transfer={transfer} locale={locale} />}
      <RegisterRuntimeProfileDialog
        open={registerDialogOpen}
        locale={locale}
        onClose={() => setRegisterDialogOpen(false)}
        onCreated={() => setRuntimeRefreshToken(t => t + 1)}
      />
      {modelPreferences.error !== undefined
        ? (
          <div className="cxms-preferences-toast" role="alert" data-model-preferences-error="true">
            <span>{modelPreferences.error}</span>
            <button
              type="button"
              className="cxms-preferences-toast-close"
              aria-label={zh ? '关闭提示' : 'Dismiss'}
              onClick={modelPreferences.clearError}
            >
              <HostIcon token="close" />
            </button>
          </div>
        )
        : null}
    </div>
  )
}

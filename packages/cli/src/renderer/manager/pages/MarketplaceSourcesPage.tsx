import { EmptyState } from '../../host-ui/EmptyState.js'
import { managerCopy } from '../../ui-copy.js'
import type { PluginManagementSnapshot } from '../../../management/contracts.js'
import { type MarketplaceModel, projectMarketplaceSource } from '../../marketplace.js'
import { MarketplaceSourceManager } from '../components/MarketplaceSourceManager.js'
import type { ManagerPluginManagementBinding } from '../model/plugin-management.js'
import { useMarketplaceSnapshot } from '../model/marketplace-store.js'
import { usePluginManagementActions } from '../model/use-plugin-management-actions.js'

export function MarketplaceSourcesPage({
  marketplace,
  locale,
  pluginManagement,
  managementSnapshot,
  managementError,
  onEdit,
}: {
  readonly onEdit: (source?: import('../components/MarketplaceSourceManager.js').MarketplaceSourceView) => void
  readonly marketplace: MarketplaceModel
  readonly locale: string
  readonly pluginManagement?: ManagerPluginManagementBinding | undefined
  readonly managementSnapshot?: PluginManagementSnapshot | undefined
  readonly managementError?: string | undefined
}) {
  const catalog = useMarketplaceSnapshot(marketplace)
  const actions = usePluginManagementActions(pluginManagement, managementSnapshot, locale)
  const zh = locale.toLowerCase().startsWith('zh')
  if (managementError !== undefined) {
    return (
      <div className="cxr-notice cxr-danger" role="alert" data-plugin-management-error="true">
        {zh ? `无法读取插件管理配置：${managementError}` : `Unable to load plugin management: ${managementError}`}
      </div>
    )
  }
  if (pluginManagement === undefined || managementSnapshot === undefined) {
    return (
      <section
        className="cxr-page cxr-empty-page cxr-settings-column cxr-settings-column--browse"
        data-settings-layout="browse"
      >
        <EmptyState
          family="marketplace-sources"
          icon="marketplace"
          state="unavailable"
          title={managerCopy(locale, 'empty.pluginManagementUnavailable')}
        />
      </section>
    )
  }
  const sources = managementSnapshot.sources.map(source => {
    const state = catalog.sourceStates.find(item => item.url === source.url)
    const projection = projectMarketplaceSource(
      {
        ...(state ?? {
          url: source.url,
          enabled: source.enabled,
          official: source.official,
          status: 'loading',
          phase: 'idle',
          stale: false,
          revalidating: false,
          attempts: 0,
        }),
        ...(source.local === undefined ? {} : { local: source.local }),
      },
      locale,
    )
    return {
      url: source.url,
      enabled: source.enabled,
      trusted: source.trusted,
      name: projection.name,
      ...(projection.description === undefined ? {} : { description: projection.description }),
      ...(state?.error === undefined ? {} : { error: state.error }),
      official: source.official,
      removable: source.removable,
      refreshing: state?.revalidating === true,
      ...(source.local === undefined ? {} : { local: source.local }),
    }
  })
  const settle = async (promise: Promise<unknown>) => {
    try {
      await promise
    } catch { /* standard Host notification owns operation feedback */ }
  }
  const refresh = async (url: string) => {
    try {
      await marketplace.reloadSource(url)
    } catch (error) {
      actions.notifyFailure('source-refresh', error)
      throw error
    }
  }
  return (
    <section
      className="cxr-page cxr-browse-page cxr-source-management-page cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
    >
      <MarketplaceSourceManager
        locale={locale}
        sources={sources}
        busyUrl={actions.busyKey}
        onEdit={onEdit}
        onSetEnabled={(url, enabled) => settle(actions.mutate(url, { kind: 'source-set-enabled', url, enabled }))}
        onRemove={url => settle(actions.mutate(url, { kind: 'source-remove', url }))}
        onRefresh={refresh}
      />
    </section>
  )
}

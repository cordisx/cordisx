import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { useMemo, useState } from 'react'
import { IconButton } from '../../host-ui/IconButton.js'
import { ActionGroup } from '../../host-ui/ActionGroup.js'
import { MoreMenu } from '../../host-ui/MoreMenu.js'
import { ManagerBrowseSearch } from '../components/ManagerBrowseSearch.js'
import type { ManagerModel, ManagerPluginSnapshot, ManagerSnapshot } from '../../manager.js'
import { managerCopy, productLocale } from '../../ui-copy.js'
import { PluginIdentityIcon } from '../components/PluginIdentityIcon.js'
import type { ManagerRouter } from '../model/routes.js'
import { usePluginLifecycleActions } from '../model/use-plugin-lifecycle-actions.js'

function bundleProvenance(snapshot: ManagerSnapshot): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>()
  for (const bundle of snapshot.pluginBundles?.bundles ?? []) {
    for (const member of bundle.members) {
      if (!member.installedViaBundle) continue
      const values = result.get(member.pluginId) ?? []
      if (!values.includes(bundle.name)) values.push(bundle.name)
      result.set(member.pluginId, values)
    }
  }
  return result
}

export function PluginsPage(
  { model, snapshot, router }: {
    readonly model: ManagerModel
    readonly snapshot: ManagerSnapshot
    readonly router: ManagerRouter
  },
) {
  const zh = productLocale(snapshot.localization.locale) === 'zh-CN'
  const [query, setQuery] = useState('')
  const lifecycle = usePluginLifecycleActions(model, snapshot)
  const normalized = query.trim().toLocaleLowerCase()
  const provenance = useMemo(() => bundleProvenance(snapshot), [snapshot])
  const plugins = useMemo(
    () =>
      snapshot.plugins.filter(plugin => {
        const bundles = provenance.get(plugin.id) ?? []
        return normalized === ''
          || `${plugin.name} ${plugin.id} ${plugin.description ?? ''} ${bundles.join(' ')}`
            .toLocaleLowerCase()
            .includes(normalized)
      }),
    [normalized, provenance, snapshot.plugins],
  )
  const empty = plugins.length === 0

  return (
    <section
      className="cxr-page cxr-browse-page"
      aria-label={managerCopy(snapshot.localization.locale, 'plugins.collection-label')}
      data-unified-plugins-page="true"
    >
      <ManagerBrowseSearch
        kind="plugins"
        locale={snapshot.localization.locale}
        value={query}
        onChange={setQuery}
        actions={
          <IconButton
            icon="marketplace"
            label={zh ? '插件商店' : 'Plugin Store'}
            description={zh ? '浏览和安装插件' : 'Browse and install plugins'}
            onClick={() => router.navigate({ kind: 'primary', page: 'marketplace' })}
          />
        }
      />

      <ManagerBrowseResults className="cxr-list cxr-plugins-results" role="list" data-installed-plugin-results="true">
        {plugins.map(plugin => {
          const bundleNames = provenance.get(plugin.id) ?? []
          return (
            <div
              key={`${plugin.source}\0${plugin.id}`}
              className="cxr-plugin-row"
              role="listitem"
              data-plugin-result-type="plugin"
              data-plugin-result-source="installed"
            >
              <button
                className="cxr-plugin-primary"
                type="button"
                data-plugin-id={plugin.id}
                aria-label={`${managerCopy(snapshot.localization.locale, 'plugins.open')} · ${plugin.name}`}
                onClick={() => router.navigate({ kind: 'plugin', pluginId: plugin.id, page: 'readme' })}
              >
                <PluginIdentityIcon
                  pluginId={plugin.id}
                  name={plugin.name}
                  icon={plugin.icon}
                  status={plugin.status}
                />
                <span className="cxr-card-body">
                  <span className="cxr-card-title">
                    {plugin.name}
                    <span className="cxr-badge" data-plugin-type-badge="plugin">
                      {zh ? '插件' : 'Plugin'}
                    </span>
                    {plugin.development === undefined
                      ? null
                      : (
                        <span className="cxr-badge" data-plugin-origin="local-dev">
                          {managerCopy(snapshot.localization.locale, 'plugins.local-development')}
                        </span>
                      )}
                    {bundleNames.map(name => (
                      <span className="cxr-badge" data-plugin-bundle-provenance={name} key={name}>
                        {zh ? `来自插件包：${name}` : `From bundle: ${name}`}
                      </span>
                    ))}
                    <span className="cxr-badge" data-plugin-status-badge={plugin.status}>
                      {plugin.status}
                    </span>
                  </span>
                  <span className="cxr-card-description">{plugin.description}</span>
                  <code className="cxr-card-code">{plugin.id}</code>
                </span>
              </button>
              <ActionGroup className="cxr-plugin-actions">
                <IconButton
                  tag="button"
                  icon={plugin.status === 'configured-disabled' ? 'enable-plugin' : 'disable-plugin'}
                  label={managerCopy(
                    snapshot.localization.locale,
                    plugin.status === 'configured-disabled' ? 'plugins.enable' : 'plugins.disable',
                  )}
                  loading={lifecycle.busyPluginId === plugin.id}
                  disabled={!lifecycle.canRun(plugin, plugin.status === 'configured-disabled' ? 'enable' : 'disable')
                    || lifecycle.busyPluginId === plugin.id}
                  onClick={() =>
                    void lifecycle.run(
                      plugin,
                      plugin.status === 'configured-disabled'
                        ? { kind: 'enable', pluginId: plugin.id }
                        : { kind: 'disable', pluginId: plugin.id, impactToken: '' },
                    )}
                />
                <IconButton
                  tag="button"
                  icon="reload-plugin"
                  label={managerCopy(snapshot.localization.locale, 'plugins.reload')}
                  loading={lifecycle.busyPluginId === plugin.id}
                  disabled={model.requestPluginLifecycle === undefined
                    || (plugin.developmentReloadAvailable !== true && !lifecycle.operationsAvailable)
                    || plugin.status !== 'active'
                    || lifecycle.busyPluginId === plugin.id}
                  onClick={() => void lifecycle.run(plugin, { kind: 'reload', pluginId: plugin.id })}
                />
                <MoreMenu
                  label={`${plugin.name} · ${managerCopy(snapshot.localization.locale, 'plugins.more-actions')}`}
                  items={[
                    {
                      id: 'logs',
                      label: managerCopy(snapshot.localization.locale, 'plugin-tab.logs'),
                      icon: 'diagnostics',
                      onSelect: () => router.navigate({ kind: 'plugin', pluginId: plugin.id, page: 'logs' }),
                    },
                    {
                      id: 'uninstall',
                      label: managerCopy(snapshot.localization.locale, 'plugins.uninstall'),
                      icon: 'uninstall-plugin',
                      disabled: !lifecycle.canRun(plugin, 'uninstall') || lifecycle.busyPluginId === plugin.id,
                      onSelect: () =>
                        void lifecycle.run(plugin, { kind: 'uninstall', pluginId: plugin.id, impactToken: '' }),
                    },
                  ]}
                />
              </ActionGroup>
            </div>
          )
        })}
        {empty
          ? (
            <EmptyState
              family="plugins"
              icon="plugins"
              state={normalized ? 'search' : 'empty'}
              title={managerCopy(snapshot.localization.locale, normalized ? 'plugins.no-matches' : 'empty.plugins')}
              description={managerCopy(
                snapshot.localization.locale,
                normalized ? 'empty.searchHelp' : 'empty.pluginsHelp',
              )}
              action={{
                label: managerCopy(
                  snapshot.localization.locale,
                  normalized ? 'empty.clearSearch' : 'empty.browsePlugins',
                ),
                onClick: () => normalized ? setQuery('') : router.navigate({ kind: 'primary', page: 'marketplace' }),
                ...(normalized ? {} : { variant: 'primary' as const }),
              }}
            />
          )
          : null}
      </ManagerBrowseResults>
    </section>
  )
}

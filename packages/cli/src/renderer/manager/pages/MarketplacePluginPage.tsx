import { EmptyState } from '../../host-ui/EmptyState.js'
import { useEffect, useState } from 'react'
import { projectPermissionCapabilityName } from '../../../permission-locales.js'
import type { PluginManagementSnapshot } from '../../../management/contracts.js'
import { type MarketplaceModel, projectMarketplacePlugin } from '../../marketplace.js'
import type { ManagerModel, ManagerSnapshot } from '../../manager.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import { productLocale } from '../../ui-copy.js'
import { type ManagerTab, ManagerTabs } from '../components/ManagerTabs.js'
import { MarkdownDocument } from '../components/MarkdownDocument.js'
import { readMarketplaceFavorites, writeMarketplaceFavorites } from '../model/marketplace-favorites.js'
import { useMarketplaceSnapshot } from '../model/marketplace-store.js'
import { useManagerMarketplaceInstaller } from '../model/use-marketplace-installer.js'
import type { ManagerRouter } from '../model/routes.js'
import { MarketplaceTrustBadges, marketplaceTrustLabels } from '../components/MarketplaceTrustBadges.js'
import { MarketplaceIcon } from '../components/MarketplaceIcon.js'
import { usePluginLifecycleActions } from '../model/use-plugin-lifecycle-actions.js'
import type { ManagerPluginManagementBinding } from '../model/plugin-management.js'
import { usePluginManagementActions } from '../model/use-plugin-management-actions.js'
import { useMarketplaceInstalled } from '../model/use-marketplace-installed.js'

type MarketplaceDetailTab = 'readme' | 'permissions' | 'authors-source'

const COPY = {
  'zh-CN': {
    tabs: { readme: 'README', permissions: '所需权限', authorsSource: '作者与来源' },
    installed: '已安装',
    install: '安装',
    update: '更新',
    installedDescription: '当前版本已经安装',
    installUnavailable: '当前 Host 尚未发布商店安装服务',
    artifactUnavailable: '该商店记录没有可安装制品',
    installing: '正在安装',
    cancelInstall: '取消安装',
    installFailed: '插件安装失败',
    installSucceeded: '插件安装完成',
    enable: '启用',
    disable: '停用',
    uninstall: '卸载',
    hide: '从商店隐藏',
    unhide: '恢复到商店',
    favorite: '收藏',
    unfavorite: '取消收藏',
    noReadme: '该商店记录没有提供 README；安装后可在插件详情中查看随包文档。',
    loadingReadme: '正在读取 README…',
    readmeUnavailable: 'README 暂时无法读取',
    noPermissions: '该插件未声明平台权限',
    permissionsUnavailable: '该商店记录尚未提供可预览的权限清单；安装前 Host 会显示最终权限授权步骤。',
    searchPermissions: '搜索权限、申请理由或类型…',
    searchPermissionsLabel: '搜索插件权限',
    noMatchingPermissions: '没有匹配的权限',
    version: '版本',
    compatibility: '兼容性',
    license: '许可证',
    source: '插件源码',
    homepage: '插件主页',
    feed: '商店来源',
    author: '作者',
    opensInNewWindow: '在新窗口打开',
    missing: '插件目录记录已不存在',
    required: '必需',
    optional: '可选',
    identityLabel: '插件信息与操作',
    detailsLabel: 'Marketplace 身份与审核信息',
    official: '官方',
    certified: '已认证',
    evidence: '查看受保护审核证据',
    officialSummary:
      '“官方”表示该插件由 CordisX 团队通过受信任发布者、源码仓库与包命名空间创建并持续维护。它只影响 Marketplace 身份、筛选和同等相关性内的产品排序；不会改变 PermissionBroker 决策，也不自动等于“已认证”。',
    certifiedSummary:
      'CordisX 已按策略 {policy} 审核当前 {version} 版本的明确制品，并认定其代码符合该版本策略。新版本或制品摘要变化后必须重新认证。',
    certifiedBoundary:
      '认证不是绝对安全保证，也不放宽沙箱、生命周期或安装审核。仅权限目录明确标记的界面能力可免去显式确认；Host 仍会按当前范围和运行实例创建可撤销、可审计的授权，其他权限照常确认。',
    mergeChain: 'v1 信任根是受保护的 Marketplace 合入链；当前不声称存在制品密码学签名。',
    fallbackDescription: '审核记录说明',
  },
  en: {
    tabs: { readme: 'README', permissions: 'Permissions', authorsSource: 'Authors & source' },
    installed: 'Installed',
    install: 'Install',
    update: 'Update',
    installedDescription: 'This version is already installed',
    installUnavailable: 'This Host has not published Marketplace installation yet',
    artifactUnavailable: 'This Marketplace record has no installable artifact',
    installing: 'Installing',
    cancelInstall: 'Cancel installation',
    installFailed: 'Plugin installation failed',
    installSucceeded: 'Plugin installation complete',
    enable: 'Enable',
    disable: 'Disable',
    uninstall: 'Uninstall',
    hide: 'Hide from Marketplace',
    unhide: 'Restore to Marketplace',
    favorite: 'Favorite',
    unfavorite: 'Remove favorite',
    noReadme: 'This catalog record does not provide a README. Packaged documentation appears after installation.',
    loadingReadme: 'Loading README…',
    readmeUnavailable: 'README is temporarily unavailable',
    noPermissions: 'This plugin declares no platform permissions',
    permissionsUnavailable:
      'This catalog record does not expose a permission preview. The Host will show the final authorization step before installation.',
    searchPermissions: 'Search permissions, request reasons, or type…',
    searchPermissionsLabel: 'Search plugin permissions',
    noMatchingPermissions: 'No matching permissions',
    version: 'Version',
    compatibility: 'Compatibility',
    license: 'License',
    source: 'Source',
    homepage: 'Homepage',
    feed: 'Marketplace source',
    author: 'Author',
    opensInNewWindow: 'opens in a new window',
    missing: 'This Marketplace record no longer exists',
    required: 'Required',
    optional: 'Optional',
    identityLabel: 'Plugin information and actions',
    detailsLabel: 'Marketplace identity and review information',
    official: 'Official',
    certified: 'Certified',
    evidence: 'View protected review evidence',
    officialSummary:
      'Official means CordisX creates and maintains this plugin through a trusted publisher, source repository, and package namespace. It affects Marketplace identity, filters, and product ordering among equally relevant results only. It never changes PermissionBroker decisions or automatically means Certified.',
    certifiedSummary:
      'CordisX reviewed the exact {version} artifact under policy {policy} and determined that its code conforms to that policy version. A new version or artifact digest requires a new certification.',
    certifiedBoundary:
      'Certification is not an absolute safety guarantee and does not relax sandbox, lifecycle, or installation review. Only interface capabilities explicitly marked in the permission catalog may omit explicit confirmation. The Host still creates a revocable, audited authorization for the current scope and runtime instance; every other permission prompts normally.',
    mergeChain:
      'The v1 trust root is the protected Marketplace merge chain; no cryptographic artifact signature is claimed.',
    fallbackDescription: 'Review record description',
  },
} as const

const marketplaceReadmeCache = new Map<string, string | null>()

function tabs(locale: 'zh-CN' | 'en'): readonly ManagerTab<MarketplaceDetailTab>[] {
  const copy = COPY[locale].tabs
  return [
    { id: 'readme', label: copy.readme, icon: 'document' },
    { id: 'permissions', label: copy.permissions, icon: 'permissions' },
    { id: 'authors-source', label: copy.authorsSource, icon: 'authors-source' },
  ]
}

export function MarketplacePluginPage({
  manager,
  marketplace,
  snapshot: managerSnapshot,
  router,
  pluginManagement,
  pluginManagementSnapshot,
}: {
  readonly manager: ManagerModel
  readonly marketplace: MarketplaceModel
  readonly snapshot: ManagerSnapshot
  readonly router: ManagerRouter
  readonly pluginManagement?: ManagerPluginManagementBinding | undefined
  readonly pluginManagementSnapshot?: PluginManagementSnapshot | undefined
}) {
  const [tab, setTab] = useState<MarketplaceDetailTab>('readme')
  const [permissionQuery, setPermissionQuery] = useState('')
  const [favorites, setFavorites] = useState(readMarketplaceFavorites)
  const [marketplaceReadme, setMarketplaceReadme] = useState<string | null | undefined>(undefined)
  const [readmeError, setReadmeError] = useState<string | undefined>(undefined)
  const route = router.route
  const snapshot = useMarketplaceSnapshot(marketplace)
  const installedPlugins = useMarketplaceInstalled(snapshot.plugins, managerSnapshot, pluginManagement)
  const identity = route.kind === 'marketplace-plugin' ? route.identity : undefined
  const plugin = identity === undefined ? undefined : snapshot.plugins.find(item => item.identity === identity)
  const locale = productLocale(managerSnapshot.localization.locale)
  const copy = COPY[locale]
  const installer = useManagerMarketplaceInstaller(manager, managerSnapshot, {
    failed: copy.installFailed,
    succeeded: copy.installSucceeded,
  })
  const lifecycle = usePluginLifecycleActions(manager, managerSnapshot)
  const management = usePluginManagementActions(
    pluginManagement,
    pluginManagementSnapshot,
    managerSnapshot.localization.locale,
  )
  useEffect(() => {
    setTab('readme')
    setPermissionQuery('')
  }, [identity])
  useEffect(() => {
    setReadmeError(undefined)
    if (plugin === undefined || plugin.artifact === undefined || manager.previewMarketplaceArtifact === undefined) {
      setMarketplaceReadme(null)
      return
    }
    const cacheKey = `${plugin.identity}\0${plugin.version}\0${plugin.artifact.integrity}`
    const cached = marketplaceReadmeCache.get(cacheKey)
    if (cached !== undefined) {
      setMarketplaceReadme(cached)
      return
    }
    const controller = new AbortController()
    setMarketplaceReadme(undefined)
    void manager.previewMarketplaceArtifact({
      schemaVersion: plugin.schemaVersion as 3 | 4 | 5 | 6 | 7 | 8,
      pluginId: plugin.id,
      version: plugin.version,
      canonicalSource: plugin.source,
      artifact: plugin.artifact,
    }, controller.signal).then(preview => {
      const readme = preview.readme ?? null
      marketplaceReadmeCache.set(cacheKey, readme)
      setMarketplaceReadme(readme)
    }).catch(error => {
      if (controller.signal.aborted) return
      setMarketplaceReadme(null)
      setReadmeError(error instanceof Error ? error.message : String(error))
    })
    return () => controller.abort()
  }, [manager, plugin])
  if (identity === undefined) return null
  if (plugin === undefined) {
    return <EmptyState icon="marketplace" family="marketplace" presentation="compact" title={copy.missing} />
  }
  const projection = projectMarketplacePlugin(plugin, managerSnapshot.localization.locale)
  const installed = installedPlugins.get(plugin.identity)
  const readme = installed?.readme ?? marketplaceReadme
  const permissions = installed === undefined
    ? []
    : managerSnapshot.permissions.filter(item =>
      item.identity.id === installed.id && item.identity.source === installed.source
    )
  const permissionName = (capability: typeof permissions[number]['capability']): string =>
    projectPermissionCapabilityName(capability, managerSnapshot.localization.locale)
  const normalizedPermissionQuery = permissionQuery.trim().toLocaleLowerCase()
  const visiblePermissions = normalizedPermissionQuery.length === 0
    ? permissions
    : permissions.filter(item =>
      [permissionName(item.capability), item.capability, item.reasonText, item.required ? copy.required : copy.optional]
        .some(value => value.toLocaleLowerCase().includes(normalizedPermissionQuery))
    )
  const favorite = favorites.has(plugin.identity)
  const trustLabels = marketplaceTrustLabels(plugin, managerSnapshot.localization.locale)
  const toggleFavorite = () => {
    setFavorites(current => {
      const next = new Set(current)
      if (next.has(plugin.identity)) next.delete(plugin.identity)
      else next.add(plugin.identity)
      writeMarketplaceFavorites(next)
      return next
    })
  }
  const externalLabel = (label: string): string =>
    locale === 'zh-CN' ? `${label}（${copy.opensInNewWindow}）` : `${label} (${copy.opensInNewWindow})`
  const links = [
    ...projection.authors.flatMap(author =>
      author.url === undefined
        ? []
        : [{ label: `${copy.author} · ${author.name}`, value: author.url, href: author.url }]
    ),
    { label: copy.source, value: plugin.source, href: plugin.source },
    ...(plugin.homepage === undefined ? [] : [{ label: copy.homepage, value: plugin.homepage, href: plugin.homepage }]),
    { label: `${copy.feed} · ${projection.feedName}`, value: plugin.feedUrl, href: plugin.feedUrl },
  ]

  const certifiedSummary = plugin.certification === undefined ? undefined : copy.certifiedSummary
    .replace('{policy}', `${plugin.certification.reviewPolicy.id} ${plugin.certification.reviewPolicy.version}`)
    .replace('{version}', plugin.version)
  const installedVersion = installed?.package?.version
  const unmanagedInstalled = installed !== undefined && installedVersion === undefined
  const exactVersionInstalled = installedVersion === plugin.version
  const installDisabled = unmanagedInstalled || exactVersionInstalled || plugin.artifact === undefined
    || !installer.available
  const installDescription = unmanagedInstalled || exactVersionInstalled
    ? copy.installedDescription
    : plugin.artifact === undefined
    ? copy.artifactUnavailable
    : installer.available
    ? copy.install
    : copy.installUnavailable
  const installing = installer.installingIdentity === plugin.identity
  const catalogIdentity = { sourceUrl: plugin.feedUrl, pluginId: plugin.id }
  const hidden =
    pluginManagementSnapshot?.hiddenCatalogEntries.some(item =>
      item.sourceUrl === catalogIdentity.sourceUrl && item.pluginId === catalogIdentity.pluginId
    ) === true

  return (
    <section
      className="cxr-page cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
      data-marketplace-plugin-detail={plugin.id}
    >
      <section
        className="cxr-plugin-identity cxr-marketplace-identity"
        aria-label={[copy.identityLabel, ...trustLabels].join(' · ')}
      >
        <MarketplaceIcon icon={plugin.icon} name={projection.name} />
        <span className="cxr-plugin-identity-copy">
          <span className="cxr-marketplace-title-row">
            <strong>{projection.name}</strong>
            <MarketplaceTrustBadges plugin={plugin} locale={managerSnapshot.localization.locale} />
          </span>
          <span className="cxr-plugin-identity-description">{projection.description}</span>
          <span className="cxr-plugin-identity-meta">
            <span>{plugin.version}</span>
            <code>{plugin.id}</code>
            <span>{projection.feedName}</span>
          </span>
        </span>
        <span className="cxr-plugin-identity-actions">
          <IconButton
            icon={installing ? 'close' : 'import-plugin'}
            label={installing
              ? installer.cancellable ? copy.cancelInstall : copy.installing
              : exactVersionInstalled
              ? copy.installed
              : installedVersion === undefined
              ? copy.install
              : copy.update}
            description={installing ? copy.installing : installDescription}
            disabled={installing && !installer.cancellable || !installing && (installDisabled || (
                  lifecycle.busyPluginId !== undefined && lifecycle.busyPluginId === installed?.id
                ))}
            aria-busy={installing}
            onClick={() => installing ? installer.cancel() : void installer.run(plugin, projection.name)}
          />
          {installed === undefined
            ? null
            : (
              <IconButton
                icon={installed.status === 'configured-disabled' ? 'enable-plugin' : 'disable-plugin'}
                label={installed.status === 'configured-disabled' ? copy.enable : copy.disable}
                loading={lifecycle.busyPluginId === installed.id}
                disabled={!lifecycle.canRun(
                  installed,
                  installed.status === 'configured-disabled' ? 'enable' : 'disable',
                )
                  || lifecycle.busyPluginId === installed.id || installing}
                onClick={() =>
                  void lifecycle.run(
                    installed,
                    installed.status === 'configured-disabled'
                      ? { kind: 'enable', pluginId: installed.id }
                      : { kind: 'disable', pluginId: installed.id, impactToken: '' },
                  )}
              />
            )}
          {installed === undefined
            ? null
            : (
              <IconButton
                icon="uninstall-plugin"
                label={copy.uninstall}
                loading={lifecycle.busyPluginId === installed.id}
                disabled={!lifecycle.canRun(installed, 'uninstall') || lifecycle.busyPluginId === installed.id
                  || installing}
                onClick={() =>
                  void lifecycle.run(installed, { kind: 'uninstall', pluginId: installed.id, impactToken: '' })}
              />
            )}
          <IconButton
            icon={favorite ? 'favorite-active' : 'favorite'}
            label={favorite ? copy.unfavorite : copy.favorite}
            aria-pressed={favorite}
            onClick={toggleFavorite}
          />
          <IconButton
            icon={hidden ? 'reset-configuration' : 'disable-plugin'}
            label={hidden ? copy.unhide : copy.hide}
            loading={management.busyKey === plugin.identity}
            disabled={pluginManagementSnapshot === undefined || management.busyKey === plugin.identity}
            onClick={() =>
              void management.mutate(plugin.identity, {
                kind: hidden ? 'catalog-unhide' : 'catalog-hide',
                identity: catalogIdentity,
              }).catch(() => undefined)}
          />
        </span>
      </section>
      {plugin.official === undefined && plugin.certification === undefined
        ? null
        : (
          <section className="cxr-marketplace-trust-details" aria-label={copy.detailsLabel}>
            {plugin.official === undefined ? null : (
              <div data-marketplace-trust-dimension="official">
                <h3>
                  <HostIcon token="marketplace-official" />
                  {copy.official}
                </h3>
                <p>{copy.officialSummary}</p>
                <p>
                  <span className="cxr-marketplace-trust-record-label">{copy.fallbackDescription}：</span>
                  {plugin.official.description.fallback}
                </p>
                <a href={plugin.official.reviewer.evidenceRef} target="_blank" rel="noopener noreferrer">
                  {copy.evidence}
                  <HostIcon token="external-link" />
                </a>
              </div>
            )}
            {plugin.certification === undefined ? null : (
              <div data-marketplace-trust-dimension="certified">
                <h3>
                  <HostIcon token="marketplace-certified" />
                  {copy.certified}
                </h3>
                <p>{certifiedSummary}</p>
                <p>
                  <span className="cxr-marketplace-trust-record-label">{copy.fallbackDescription}：</span>
                  {plugin.certification.description.fallback}
                </p>
                <p>{copy.certifiedBoundary}</p>
                <p>{copy.mergeChain}</p>
                <a href={plugin.certification.reviewer.evidenceRef} target="_blank" rel="noopener noreferrer">
                  {copy.evidence}
                  <HostIcon token="external-link" />
                </a>
              </div>
            )}
          </section>
        )}
      <ManagerTabs label="插件商店详情" tabs={tabs(locale)} value={tab} onChange={setTab} />
      {tab === 'readme' && (
        <div role="tabpanel" aria-label={copy.tabs.readme}>
          {readme === undefined
            ? (
              <EmptyState
                icon="marketplace"
                family="marketplace"
                presentation="compact"
                state="loading"
                title={copy.loadingReadme}
              />
            )
            : readme === null
            ? (
              <EmptyState
                icon="marketplace"
                family="marketplace"
                presentation="compact"
                state={readmeError === undefined ? 'empty' : 'error'}
                title={readmeError === undefined ? copy.noReadme : `${copy.readmeUnavailable}：${readmeError}`}
              />
            )
            : <MarkdownDocument source={readme} />}
        </div>
      )}
      {tab === 'permissions' && (
        <div role="tabpanel" aria-label={copy.tabs.permissions}>
          <SearchToolbar
            clearLabel={locale.startsWith('zh') ? '清除搜索' : 'Clear search'}
            value={permissionQuery}
            aria-label={copy.searchPermissionsLabel}
            placeholder={copy.searchPermissions}
            onChange={setPermissionQuery}
          />
          <div className="cxr-list cxr-permission-list" role="list">
            {visiblePermissions.map(item => (
              <article className="cxr-card cxr-permission-summary" role="listitem" key={item.capability}>
                <span className="cxr-card-icon">
                  <HostIcon token="permissions" />
                </span>
                <span className="cxr-card-body">
                  <span className="cxr-card-title">{permissionName(item.capability)}</span>
                  <span className="cxr-card-description">{item.reasonText}</span>
                  <code className="cxr-card-code">{item.capability}</code>
                </span>
                <span className="cxr-status">{item.required ? copy.required : copy.optional}</span>
              </article>
            ))}
            {permissions.length === 0
              ? (
                <EmptyState
                  icon="marketplace"
                  family="marketplace"
                  presentation="compact"
                  state={installed === undefined ? 'unavailable' : 'empty'}
                  title={installed === undefined ? copy.permissionsUnavailable : copy.noPermissions}
                />
              )
              : visiblePermissions.length === 0
              ? (
                <EmptyState
                  icon="marketplace"
                  family="marketplace"
                  presentation="compact"
                  state="search"
                  title={copy.noMatchingPermissions}
                />
              )
              : null}
          </div>
        </div>
      )}
      {tab === 'authors-source' && (
        <div role="tabpanel" aria-label={copy.tabs.authorsSource}>
          <div className="cxr-marketplace-detail-grid">
            <section className="cxr-metric">
              <span>{copy.version}</span>
              <strong>{plugin.version}</strong>
            </section>
            <section className="cxr-metric">
              <span>{copy.compatibility}</span>
              <strong>{plugin.compatibility.cordisx}</strong>
            </section>
            <section className="cxr-metric">
              <span>{copy.license}</span>
              <strong>{plugin.license}</strong>
            </section>
            {links.map(link => (
              <a
                key={`${link.label}:${link.href}`}
                className="cxr-card cxr-marketplace-source-link"
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={externalLabel(link.label)}
              >
                <span className="cxr-card-icon">
                  <HostIcon token="authors-source" />
                </span>
                <span className="cxr-card-body">
                  <span className="cxr-card-title">{link.label}</span>
                  <code className="cxr-card-code">{link.value}</code>
                </span>
                <HostIcon token="external-link" />
              </a>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

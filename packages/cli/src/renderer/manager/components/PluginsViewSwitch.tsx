import { HostIcon } from '../../host-ui/HostIcon.js'
import { productLocale } from '../../ui-copy.js'
import type { ManagerRouter } from '../model/routes.js'

export function PluginsViewSwitch({
  view,
  locale,
  router,
}: {
  readonly view: 'installed' | 'marketplace'
  readonly locale: string
  readonly router: ManagerRouter
}) {
  const zh = productLocale(locale) === 'zh-CN'
  const installedLabel = zh ? '插件管理' : 'Installed plugins'
  const storeLabel = zh ? '插件商店' : 'Plugin Store'
  const activeView = router.route.kind === 'primary' && router.route.page === 'plugins'
    ? 'installed'
    : router.route.kind === 'primary' && router.route.page === 'marketplace'
    ? 'marketplace'
    : view
  return (
    <div
      className="cxr-plugins-view-switch"
      role="group"
      aria-label={zh ? '插件视图' : 'Plugins view'}
      data-plugins-view-switch="true"
    >
      <button
        type="button"
        className="cxr-plugins-view-option"
        data-plugins-view="installed"
        aria-label={installedLabel}
        title={installedLabel}
        aria-pressed={activeView === 'installed'}
        onClick={() => {
          if (activeView !== 'installed') router.navigate({ kind: 'primary', page: 'plugins' })
        }}
      >
        <HostIcon token="plugins" state={activeView === 'installed' ? 'active' : 'default'} />
        <span>{zh ? '已安装' : 'Installed'}</span>
      </button>
      <button
        type="button"
        className="cxr-plugins-view-option"
        data-plugins-view="marketplace"
        aria-label={storeLabel}
        title={storeLabel}
        aria-pressed={activeView === 'marketplace'}
        onClick={() => {
          if (activeView !== 'marketplace') router.navigate({ kind: 'primary', page: 'marketplace' })
        }}
      >
        <HostIcon token="marketplace" state={activeView === 'marketplace' ? 'active' : 'default'} />
        <span>{zh ? '商店' : 'Store'}</span>
      </button>
    </div>
  )
}

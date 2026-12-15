import { useRef } from 'react'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerIconToken } from '../../icons.js'
import { managerCopy } from '../../ui-copy.js'
import type { ManagerRoute } from '../model/routes.js'
import { ManagerColumnHeader } from './ManagerHeader.js'

export type StandaloneMarketplaceFilters = {
  readonly officialOnly: boolean
  readonly certifiedOnly: boolean
}

/** Built-in applications expose only destinations and filters they actually own. */
export function StandaloneUtilityNavigation({
  section,
  locale,
  route,
  filters,
  onFiltersChange,
  onSelect,
  onCollapse,
  collapseLabel,
}: {
  readonly section: 'marketplace' | 'model-services'
  readonly locale: string
  readonly route: ManagerRoute
  readonly filters: StandaloneMarketplaceFilters
  readonly onFiltersChange: (filters: StandaloneMarketplaceFilters) => void
  readonly onSelect: (route: ManagerRoute) => void
  readonly onCollapse?: () => void
  readonly collapseLabel?: string
}) {
  const navigation = useRef<HTMLElement>(null)
  const zh = locale.toLowerCase().startsWith('zh')
  const copy = zh
    ? {
      marketplace: '插件商店',
      all: '全部插件',
      official: '官方插件',
      certified: '认证插件',
      sources: '商店来源',
      models: '模型服务',
      allModels: '全部模型服务',
      execution: '执行配置与审批',
    }
    : {
      marketplace: 'Plugin Store',
      all: 'All plugins',
      official: 'Official plugins',
      certified: 'Certified plugins',
      sources: 'Store sources',
      models: 'Model services',
      allModels: 'All model services',
      execution: 'Execution settings and approvals',
    }
  const browse = route.kind === 'primary' && route.page === 'marketplace'
  const sources = route.kind === 'marketplace-sources' || route.kind === 'marketplace-source-edit'
  const mainStore: ManagerRoute = { kind: 'primary', page: 'marketplace' }
  const button = (
    name: string,
    icon: ManagerIconToken,
    action: () => void,
    state?: 'current' | boolean,
    surfaceToken?: string,
  ) => (
    <button
      key={name}
      type="button"
      className="cxr-nav-destination"
      {...(state === 'current' ? { 'aria-current': 'page' as const } : {})}
      {...(typeof state === 'boolean' ? { 'aria-pressed': state } : {})}
      onClick={action}
    >
      <HostIcon token={icon} {...(surfaceToken === undefined ? {} : { surfaceToken })} />
      <span>{name}</span>
    </button>
  )
  return (
    <nav
      ref={navigation}
      className="cxr-nav"
      aria-label={section === 'marketplace' ? copy.marketplace : copy.models}
      onKeyDown={event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        const buttons = [...(navigation.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
        const current = buttons.indexOf(event.target as HTMLButtonElement)
        if (current < 0 || buttons.length === 0) return
        event.preventDefault()
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : event.key === 'ArrowUp'
          ? (current - 1 + buttons.length) % buttons.length
          : (current + 1) % buttons.length
        buttons[index]?.focus()
      }}
    >
      <ManagerColumnHeader
        leading={section === 'marketplace'
          ? <HostIcon token="marketplace" />
          : <HostIcon token="models-read" surfaceToken="host:model-services" />}
        heading={<h1 className="cxr-nav-title">{section === 'marketplace' ? copy.marketplace : copy.models}</h1>}
        actions={onCollapse === undefined
          ? undefined
          : (
            <button
              type="button"
              className="cxr-ui-icon-action cxr-column-collapse"
              aria-label={collapseLabel ?? managerCopy(locale, 'manager.nav.collapse')}
              title={collapseLabel ?? managerCopy(locale, 'manager.nav.collapse')}
              aria-expanded="true"
              onClick={onCollapse}
            >
              <HostIcon token="host:sidebar-collapse" surfaceToken="host:sidebar-collapse" size={16} />
            </button>
          )}
      />
      <div className="cxr-nav-group">
        {section === 'marketplace'
          ? (
            <>
              {button(copy.all, 'marketplace', () => {
                onFiltersChange({ officialOnly: false, certifiedOnly: false })
                onSelect(mainStore)
              }, browse && !filters.officialOnly && !filters.certifiedOnly ? 'current' : undefined)}
              {button(copy.official, 'marketplace-official', () => {
                onFiltersChange({ ...filters, officialOnly: browse ? !filters.officialOnly : true })
                onSelect(mainStore)
              }, filters.officialOnly)}
              {button(copy.certified, 'marketplace-certified', () => {
                onFiltersChange({ ...filters, certifiedOnly: browse ? !filters.certifiedOnly : true })
                onSelect(mainStore)
              }, filters.certifiedOnly)}
              {button(
                copy.sources,
                'marketplace-source-edit',
                () => onSelect({ kind: 'marketplace-sources' }),
                sources ? 'current' : undefined,
              )}
            </>
          )
          : (
            <>
              {button(
                copy.allModels,
                'models-read',
                () => onSelect({ kind: 'primary', page: 'model-services' }),
                route.kind === 'primary' && route.page === 'model-services' ? 'current' : undefined,
                'host:model-services',
              )}
              {button(
                copy.execution,
                'turns-control',
                () => onSelect({ kind: 'chat-execution' }),
                route.kind === 'chat-execution' ? 'current' : undefined,
              )}
            </>
          )}
      </div>
    </nav>
  )
}

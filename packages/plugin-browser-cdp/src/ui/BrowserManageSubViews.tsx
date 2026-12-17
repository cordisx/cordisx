import { useMemo, useState } from 'react'
import { Button, EmptyState, IconButton, SidebarSearchBar } from 'cordisx/ui'
import type { BrowserHistoryEntry, BrowserMeshNodeSummary } from '../types.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'
import {
  CheckIcon,
  CloseIcon,
  ExternalLinkIcon,
  GlobeIcon,
  MonitorIcon,
  PlusIcon,
  SettingsIcon,
} from './browser-cdp-icons.js'
import { BrowserCdpHistoryView } from './BrowserCdpHistoryView.js'
import { BrowserProfilesPage } from './BrowserProfilesPage.js'

export interface BrowserScopedPageItem {
  readonly id: string
  readonly title: string
  readonly url: string
  readonly sessionId?: string | undefined
  readonly targetId?: string | undefined
  readonly browserWindowId?: number | undefined
  readonly discoveredEndpointId?: string | undefined
  readonly profileId?: string | undefined
  readonly faviconDataUrl?: string | undefined
  readonly active?: boolean | undefined
}

const NODES_SETTINGS_PATH = '/manager/mesh/nodes'

export function BrowserManagePagesView(props: {
  readonly zh: boolean
  readonly pages: readonly BrowserScopedPageItem[]
  readonly onNewPage: () => void
  readonly onSelectPage: (page: BrowserScopedPageItem) => void
  readonly onClosePage?: ((page: BrowserScopedPageItem) => void) | undefined
}) {
  const { zh, pages, onNewPage, onSelectPage, onClosePage } = props
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return pages
    return pages.filter(p => p.title.toLowerCase().includes(q) || p.url.toLowerCase().includes(q))
  }, [pages, query])

  return (
    <div className="cxb-history-view" data-browser-manage-pages-view="true">
      <div className="cxb-detail-header">
        <div className="cxb-breadcrumb">
          <span className="cxb-breadcrumb-name">{zh ? '页面管理' : 'Pages'}</span>
        </div>
        <Button size="small" variant="primary" data-action="manage-pages-new" onClick={onNewPage}>
          <PlusIcon size={14} />
          <span>{zh ? '新建页面' : 'New page'}</span>
        </Button>
      </div>

      <SidebarSearchBar
        open={true}
        autoFocus={false}
        value={query}
        onChange={setQuery}
        placeholder={zh ? '搜索当前账号与设备下已打开的页面…' : 'Search open pages for current account & device…'}
        aria-label={zh ? '搜索页面' : 'Search pages'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
      />

      {filtered.length === 0
        ? (
          <EmptyState
            title={pages.length === 0
              ? (zh ? '暂无已打开的页面' : 'No open pages')
              : (zh ? '没有匹配的页面' : 'No matching pages')}
            description={zh
              ? '点击右上角「新建页面」打开新的浏览器标签页。'
              : 'Click "New page" to open a new browser tab.'}
          />
        )
        : (
          <div className="cxb-list">
            {filtered.map(page => (
              <div key={page.id} className="cxb-history-row" data-manage-page-row={page.id}>
                <button
                  type="button"
                  className="cxb-history-row-main"
                  data-action="switch-managed-page"
                  onClick={() => onSelectPage(page)}
                >
                  {page.faviconDataUrl
                    ? <img src={page.faviconDataUrl} alt="" className="cxb-menu-avatar" />
                    : <GlobeIcon size={16} />}
                  <span className="cxb-newtab-row-copy">
                    <span className="cxb-history-row-title">{page.title}</span>
                    {page.url ? <span className="cxb-history-row-url">{page.url}</span> : null}
                  </span>
                  {page.active ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
                </button>
                {onClosePage && page.sessionId && page.targetId
                  ? (
                    <IconButton
                      size="small"
                      className="cxb-history-remove"
                      icon={<CloseIcon size={14} />}
                      label={zh ? '关闭页面' : 'Close page'}
                      data-action="close-managed-page"
                      onClick={() => onClosePage(page)}
                    />
                  )
                  : null}
              </div>
            ))}
          </div>
        )}
    </div>
  )
}

function formatHealthLabel(health: BrowserMeshNodeSummary['health'], isSelf: boolean, zh: boolean): string {
  if (isSelf) return zh ? '本机在线' : 'Local online'
  if (health === 'healthy') return zh ? '在线' : 'Online'
  if (health === 'degraded') return zh ? '降级' : 'Degraded'
  if (health === 'offline') return zh ? '离线' : 'Offline'
  return zh ? '已连接' : 'Connected'
}

export function BrowserManageDevicesView(props: {
  readonly zh: boolean
  readonly nodes: readonly BrowserMeshNodeSummary[]
  readonly selectedNodeId: string
  readonly onSelectNode: (nodeId: string) => void
  readonly onNavigateToSettings: (path: string) => void
}) {
  const { zh, nodes, selectedNodeId, onSelectNode, onNavigateToSettings } = props
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return nodes
    return nodes.filter(n => n.displayName.toLowerCase().includes(q) || n.nodeId.toLowerCase().includes(q))
  }, [nodes, query])

  return (
    <div className="cxb-history-view" data-browser-manage-devices-view="true">
      <div className="cxb-detail-header">
        <div className="cxb-breadcrumb">
          <span className="cxb-breadcrumb-name">{zh ? '设备管理' : 'Devices'}</span>
        </div>
        <Button
          size="small"
          variant="secondary"
          data-action="open-host-node-settings"
          onClick={() => onNavigateToSettings(NODES_SETTINGS_PATH)}
        >
          <SettingsIcon size={14} />
          <span>{zh ? '节点集群设置' : 'Node settings'}</span>
          <ExternalLinkIcon size={13} />
        </Button>
      </div>

      <SidebarSearchBar
        open={true}
        autoFocus={false}
        value={query}
        onChange={setQuery}
        placeholder={zh ? '搜索设备名称或节点 ID…' : 'Search device name or node ID…'}
        aria-label={zh ? '搜索设备' : 'Search devices'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
      />

      {filtered.length === 0
        ? (
          <EmptyState
            title={nodes.length === 0
              ? (zh ? '暂无可用设备' : 'No devices available')
              : (zh ? '没有匹配的设备' : 'No matching devices')}
            description={zh
              ? '可前往「节点集群设置」配对或管理远端设备。'
              : 'Open "Node settings" to pair or manage remote devices.'}
          />
        )
        : (
          <div className="cxb-list">
            {filtered.map(node => {
              const selected = node.nodeId === selectedNodeId
              const title = node.isSelf
                ? (node.displayName && node.displayName !== '本机' && node.displayName !== 'Local'
                  ? `${zh ? '本机' : 'Local'} · ${node.displayName}`
                  : (zh ? '本机' : 'Local'))
                : node.displayName
              return (
                <div key={node.nodeId} className="cxb-history-row" data-manage-device-row={node.nodeId}>
                  <button
                    type="button"
                    className="cxb-history-row-main"
                    data-action="select-managed-device"
                    onClick={() => onSelectNode(node.nodeId)}
                  >
                    <MonitorIcon size={16} />
                    <span className="cxb-newtab-row-copy">
                      <span className="cxb-history-row-title">{title}</span>
                      <span className="cxb-history-row-url">
                        {formatHealthLabel(node.health, node.isSelf, zh)} · {node.nodeId}
                      </span>
                    </span>
                    {selected ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
                  </button>
                </div>
              )
            })}
          </div>
        )}
    </div>
  )
}

export function BrowserSpecialPaneView(props: {
  readonly view: unknown
  readonly zh: boolean
  readonly locale: string
  readonly theme?: 'light' | 'dark' | undefined
  readonly api: BrowserCdpApiClient
  readonly pages: readonly BrowserScopedPageItem[]
  readonly nodes: readonly BrowserMeshNodeSummary[]
  readonly selectedNodeId: string
  readonly historyEntries: readonly BrowserHistoryEntry[]
  readonly onNewPage: () => void
  readonly onSelectPage: (page: BrowserScopedPageItem) => void
  readonly onClosePage: (page: BrowserScopedPageItem) => void
  readonly onSelectNode: (nodeId: string) => void
  readonly onNavigateToSettings: (path: string) => void
  readonly onOpenHistoryUrl: (url: string) => void
  readonly onRemoveHistoryEntry: (url: string) => void
  readonly onClearHistory: () => void
}) {
  if (props.view === 'manage-pages') {
    return (
      <div className="cxb-root cxb-pane cxb-manage-pane" data-theme={props.theme} data-browser-manage-pages-pane="true">
        <BrowserManagePagesView
          zh={props.zh}
          pages={props.pages}
          onNewPage={props.onNewPage}
          onSelectPage={props.onSelectPage}
          onClosePage={props.onClosePage}
        />
      </div>
    )
  }

  if (props.view === 'manage-devices') {
    return (
      <div
        className="cxb-root cxb-pane cxb-manage-pane"
        data-theme={props.theme}
        data-browser-manage-devices-pane="true"
      >
        <BrowserManageDevicesView
          zh={props.zh}
          nodes={props.nodes}
          selectedNodeId={props.selectedNodeId}
          onSelectNode={props.onSelectNode}
          onNavigateToSettings={props.onNavigateToSettings}
        />
      </div>
    )
  }

  if (props.view === 'manage-accounts' || props.view === 'manage') {
    return (
      <div className="cxb-root cxb-pane cxb-manage-pane" data-theme={props.theme} data-browser-manage-pane="true">
        <BrowserProfilesPage locale={props.locale} apiClient={props.api} theme={props.theme} />
      </div>
    )
  }

  if (props.view === 'history') {
    return (
      <div className="cxb-root cxb-pane cxb-manage-pane" data-theme={props.theme} data-browser-history-pane="true">
        <BrowserCdpHistoryView
          zh={props.zh}
          entries={props.historyEntries}
          onOpenUrl={props.onOpenHistoryUrl}
          onRemoveEntry={props.onRemoveHistoryEntry}
          onClearAll={props.onClearHistory}
        />
      </div>
    )
  }

  return null
}

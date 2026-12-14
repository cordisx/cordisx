import { ManagerBrowseResults } from './ManagerBrowseResults.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { managerCopy } from '../../ui-copy.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import { useEffect, useState } from 'react'
import { Switch } from 'tdesign-react/es/switch/index.js'
import { HostEditorDialog } from '../../dialogs/internal.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { ActionGroup } from '../../host-ui/ActionGroup.js'
import { MoreMenu } from '../../host-ui/MoreMenu.js'

export interface MarketplaceSourceView {
  readonly url: string
  readonly enabled: boolean
  readonly trusted: boolean
  readonly name: string
  readonly description?: string
  readonly error?: string
  readonly official: boolean
  readonly removable: boolean
  readonly refreshing: boolean
  readonly local?: { readonly name?: string; readonly description?: string }
}

export interface MarketplaceSourceInput {
  readonly url: string
  readonly enabled: boolean
  readonly trusted: boolean
  readonly local?: { readonly name?: string; readonly description?: string }
}

export interface MarketplaceSourceManagerProps {
  readonly locale: string
  readonly sources: readonly MarketplaceSourceView[]
  readonly busyUrl?: string | undefined
  readonly onEdit: (source?: MarketplaceSourceView) => void
  readonly onSetEnabled: (url: string, enabled: boolean) => Promise<void>
  readonly onRemove: (url: string) => Promise<void>
  readonly onRefresh: (url: string) => Promise<void>
}

export const MARKETPLACE_SOURCE_COPY = {
  'zh-CN': {
    add: '添加来源',
    search: '搜索插件来源',
    searchPlaceholder: '搜索名称、介绍或 URL…',
    more: '更多来源操作',
    edit: '编辑来源',
    save: '保存',
    cancel: '取消',
    url: '来源地址',
    urlPlaceholder: 'https://…/marketplace.json',
    name: '本地名称（可选）',
    description: '本地描述（可选）',
    enabled: '启用',
    trusted: '信任此商店的认证',
    trustedDescription: '仅对该商店签发且来源、版本、归档摘要、有效期和能力范围完全匹配的认证生效。',
    disabled: '停用',
    copy: '复制来源地址',
    remove: '删除来源',
    removeDescription: '删除后，该来源及其隐藏记录将从当前配置中移除。',
    error: '查看来源错误',
    errorTitle: '来源错误',
    retry: '重试',
    close: '关闭',
    empty: '尚未配置插件来源',
    noMatches: '没有匹配的插件来源',
  },
  en: {
    add: 'Add source',
    search: 'Search Marketplace sources',
    searchPlaceholder: 'Search names, descriptions, or URLs…',
    more: 'More source actions',
    edit: 'Edit source',
    save: 'Save',
    cancel: 'Cancel',
    url: 'Source URL',
    urlPlaceholder: 'https://…/marketplace.json',
    name: 'Local name (optional)',
    description: 'Local description (optional)',
    enabled: 'Enable',
    trusted: 'Trust certifications from this Marketplace',
    trustedDescription:
      'Only exact source, version, archive digest, expiry, and capability scope matches are accepted.',
    disabled: 'Disable',
    copy: 'Copy source URL',
    remove: 'Remove source',
    removeDescription: 'This source and its hidden records will be removed from the current configuration.',
    error: 'View source error',
    errorTitle: 'Source error',
    retry: 'Retry',
    close: 'Close',
    empty: 'No Marketplace sources are configured',
    noMatches: 'No Marketplace sources match your search',
  },
} as const

function localeKey(locale: string): keyof typeof MARKETPLACE_SOURCE_COPY {
  return locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

export function MarketplaceSourceManager({
  locale,
  sources,
  busyUrl,
  onEdit,
  onSetEnabled,
  onRemove,
  onRefresh,
}: MarketplaceSourceManagerProps) {
  const copy = MARKETPLACE_SOURCE_COPY[localeKey(locale)]
  const [query, setQuery] = useState('')
  const [removingUrl, setRemovingUrl] = useState<string>()
  const [sourceError, setSourceError] = useState<{ readonly url: string; readonly message: string }>()
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const visibleSources = normalizedQuery === ''
    ? sources
    : sources.filter(source =>
      [source.name, source.description ?? '', source.url]
        .some(value => value.toLocaleLowerCase().includes(normalizedQuery))
    )
  const removing = removingUrl === undefined ? undefined : sources.find(source => source.url === removingUrl)
  const failed = sourceError === undefined ? undefined : sources.find(source => source.url === sourceError.url)
  useEffect(() => {
    if (sourceError === undefined) return
    if (failed?.error !== undefined && failed.error !== sourceError.message) {
      setSourceError({ url: failed.url, message: failed.error })
    } else if (failed === undefined || (failed.error === undefined && !failed.refreshing)) {
      setSourceError(undefined)
    }
  }, [failed, sourceError])
  const remove = async () => {
    if (removing === undefined) return
    try {
      await onRemove(removing.url)
      setRemovingUrl(undefined)
    } catch { /* existing Host management notification owns failure feedback */ }
  }
  const retry = async () => {
    if (failed === undefined) return
    try {
      await onRefresh(failed.url)
    } catch { /* keep the real source error visible until a successful snapshot clears it */ }
  }
  return (
    <>
      <SearchToolbar
        aria-label={copy.search}
        clearLabel={locale.startsWith('zh') ? '清除搜索' : 'Clear search'}
        value={query}
        placeholder={copy.searchPlaceholder}
        onChange={setQuery}
        actions={
          <>
            <IconButton icon="marketplace-source-add" label={copy.add} onClick={() => onEdit()} />
          </>
        }
      />
      <ManagerBrowseResults className="cxr-list" data-marketplace-source-list="true">
        {visibleSources.map(source => {
          const busy = busyUrl === source.url
          return (
            <section className="cxr-card cxr-source-row" key={source.url} data-marketplace-source={source.url}>
              <span className="cxr-card-body">
                <span className="cxr-card-title">{source.name}</span>
                <span className="cxr-card-description">{source.description ?? source.error}</span>
                <code className="cxr-card-code">{source.url}</code>
              </span>
              <span className="cxr-source-actions">
                <Switch
                  value={source.enabled}
                  disabled={busy}
                  aria-label={`${source.enabled ? copy.disabled : copy.enabled} ${source.name}`}
                  onChange={enabled => void onSetEnabled(source.url, enabled)}
                />
                <ActionGroup>
                  {source.error === undefined
                    ? null
                    : (
                      <IconButton
                        icon="diagnostics"
                        label={`${copy.error}: ${source.name}`}
                        description={source.error}
                        loading={source.refreshing}
                        theme="danger"
                        onClick={() => setSourceError({ url: source.url, message: source.error! })}
                      />
                    )}
                  <MoreMenu
                    label={`${copy.more}: ${source.name}`}
                    items={[{
                      id: 'edit',
                      label: copy.edit,
                      icon: 'marketplace-source-edit',
                      disabled: busy,
                      onSelect: () => onEdit(source),
                    }, {
                      id: 'copy',
                      label: copy.copy,
                      icon: 'marketplace-source-copy',
                      disabled: busy || window.navigator.clipboard === undefined,
                      onSelect: () => void window.navigator.clipboard.writeText(source.url),
                    }, {
                      id: 'remove',
                      label: copy.remove,
                      icon: 'delete',
                      theme: 'error',
                      disabled: busy || !source.removable,
                      onSelect: () => setRemovingUrl(source.url),
                    }]}
                  />
                </ActionGroup>
              </span>
            </section>
          )
        })}
        {visibleSources.length === 0
          ? (
            <EmptyState
              family="marketplace-sources"
              icon="marketplace"
              state={query.trim() ? 'search' : 'empty'}
              title={query.trim() ? copy.noMatches : copy.empty}
              description={query.trim() ? managerCopy(locale, 'empty.searchHelp') : undefined}
              action={query.trim()
                ? { label: managerCopy(locale, 'empty.clearSearch'), onClick: () => setQuery('') }
                : {
                  label: copy.add,
                  onClick: () => onEdit(),
                  variant: 'primary',
                }}
            />
          )
          : null}
      </ManagerBrowseResults>
      <HostEditorDialog
        visible={removing !== undefined}
        header={copy.remove}
        confirmBtn={{ content: copy.remove, theme: 'danger' }}
        cancelBtn={copy.cancel}
        showOwner={false}
        onClose={() => setRemovingUrl(undefined)}
        onConfirm={remove}
      >
        <div className="cxr-dialog-form">
          <strong>{removing?.name}</strong>
          <p>{copy.removeDescription}</p>
          <code>{removing?.url}</code>
        </div>
      </HostEditorDialog>
      <HostEditorDialog
        visible={sourceError !== undefined}
        header={copy.errorTitle}
        confirmBtn={{ content: copy.retry, disabled: failed?.refreshing === true }}
        cancelBtn={copy.close}
        showOwner={false}
        onClose={() => setSourceError(undefined)}
        onConfirm={retry}
      >
        <div className="cxr-dialog-form">
          <strong>{failed?.name}</strong>
          <code>{failed?.url}</code>
          <div className="cxr-danger" role="alert">{sourceError?.message}</div>
        </div>
      </HostEditorDialog>
    </>
  )
}

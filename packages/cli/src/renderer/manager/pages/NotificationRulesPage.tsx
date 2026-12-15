import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import { managerCopy } from '../../ui-copy.js'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'

export function NotificationRulesPage({ center, locale }: { center: NotificationCenter; locale: string }) {
  useSyncExternalStore(center.subscribe, center.snapshot, center.snapshot)
  const zh = locale.startsWith('zh')
  const [query, setQuery] = useState('')
  const rules = center.getRules()
  const normalized = query.trim().toLocaleLowerCase()
  const filteredRules = useMemo(
    () =>
      rules.filter(rule =>
        normalized === ''
        || `${rule.name} ${rule.kind ?? ''} ${rule.id}`.toLocaleLowerCase().includes(normalized)
      ),
    [normalized, rules],
  )
  const t = (cn: string, en: string) => zh ? cn : en
  return (
    <section
      className={`cxr-page cxr-browse-page cxr-notification-rules cxr-settings-column cxr-settings-column--browse${
        rules.length === 0 ? ' cxr-empty-page' : ''
      }`}
      data-settings-layout="browse"
      data-notification-rules-page="true"
    >
      {center.persistenceError
        ? (
          <div className="cxr-notice" role="alert">
            {t('规则仅在当前窗口生效，暂时无法保存。', 'Rules apply in this window only; saving is unavailable.')}
          </div>
        )
        : null}
      {rules.length > 0
        ? (
          <SearchToolbar
            value={query}
            onChange={setQuery}
            placeholder={t('搜索屏蔽规则或通知类型…', 'Search muted rules or notification types…')}
            aria-label={t('搜索通知规则', 'Search notification rules')}
            clearLabel={t('清除搜索', 'Clear search')}
          />
        )
        : null}
      <ManagerBrowseResults className="cxacc-collection-list" role="list">
        {rules.length === 0
          ? (
            <EmptyState
              family="notification-rules"
              icon="settings"
              title={managerCopy(locale, 'empty.notifications')}
              description={managerCopy(locale, 'empty.notificationsHelp')}
            />
          )
          : filteredRules.length === 0
          ? (
            <EmptyState
              family="notification-rules"
              icon="settings"
              state="search"
              title={t('没有匹配的通知规则', 'No matching notification rules')}
              description={t('尝试更换关键词或清除筛选条件。', 'Try another keyword or clear the search filter.')}
              action={{ label: t('清除搜索', 'Clear search'), onClick: () => setQuery('') }}
            />
          )
          : filteredRules.map(rule => (
            <div className="cxacc-collection-card cxr-notification-rule" role="listitem" key={rule.id}>
              <span className="cxacc-card-icon" aria-hidden="true">
                <HostIcon token="host:bell" surfaceToken="host:bell" size={16} />
              </span>
              <div className="cxacc-row-main">
                <div className="cxacc-title-line">
                  <strong>{rule.name}</strong>
                  <span className="cxacc-pill" data-tone="neutral">
                    {rule.kind ?? t('所有通知', 'All notifications')}
                  </span>
                </div>
                <small className="cxacc-item-meta">
                  {rule.expiresAt
                    ? new Date(rule.expiresAt).toLocaleString()
                    : t('持续屏蔽', 'Muted until restored')}
                </small>
              </div>
              <Button
                variant="outline"
                onClick={() =>
                  center.removeRule(rule.id)}
              >
                {t('恢复通知', 'Restore notifications')}
              </Button>
            </div>
          ))}
      </ManagerBrowseResults>
    </section>
  )
}

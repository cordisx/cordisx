import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ShareRecordWithUrl } from '../../../cli/manager-share-store.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { RowActionButton, RowActions } from '../../host-ui/RowActions.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { writeTextToClipboard } from '../clipboard.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import { formatShareExpiry } from '../model/auth-settings.js'

/** Focused browse-mode Settings page for managing active anonymous session share links. */
export function ShareLinksPage(
  { locale, notifications }: {
    readonly locale: string
    readonly notifications?: NotificationCenter
  },
) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [query, setQuery] = useState('')
  const [copiedShareId, setCopiedShareId] = useState<string | null>(null)
  const [copiedShareJsonId, setCopiedShareJsonId] = useState<string | null>(null)
  const [shares, setShares] = useState<readonly ShareRecordWithUrl[]>([])
  const hasLoadedRef = useRef(false)
  const inflightRef = useRef(false)

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:share-links',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.share-links', type, message })
    bound?.dispose()
  }, [notifications])

  const loadShares = useCallback(async (options?: { readonly silent?: boolean }) => {
    if (inflightRef.current) return
    inflightRef.current = true
    const silent = options?.silent === true && hasLoadedRef.current
    if (!silent) setLoading(true)
    try {
      const res = await fetch('/api/shares', { credentials: 'same-origin' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as { shares: ShareRecordWithUrl[] }
      setShares(data.shares ?? [])
      setLoadFailed(false)
      hasLoadedRef.current = true
    } catch {
      if (!hasLoadedRef.current) setLoadFailed(true)
    } finally {
      inflightRef.current = false
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadShares()
    const revalidate = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void loadShares({ silent: true })
    }
    window.addEventListener('focus', revalidate)
    document.addEventListener('visibilitychange', revalidate)
    return () => {
      window.removeEventListener('focus', revalidate)
      document.removeEventListener('visibilitychange', revalidate)
    }
  }, [loadShares])

  const copyShareUrl = async (shareId: string, shareUrl: string) => {
    const copied = await writeTextToClipboard(shareUrl)
    if (copied) {
      setCopiedShareId(shareId)
      setTimeout(() => setCopiedShareId(prev => prev === shareId ? null : prev), 1800)
    } else {
      notify('error', zh ? '复制分享链接失败，请手动复制。' : 'Failed to copy share link.')
    }
  }

  const copyShareJsonUrl = async (shareId: string, jsonUrl: string) => {
    const copied = await writeTextToClipboard(jsonUrl)
    if (copied) {
      setCopiedShareJsonId(shareId)
      setTimeout(() => setCopiedShareJsonId(prev => prev === shareId ? null : prev), 1800)
    } else {
      notify('error', zh ? '复制 JSON 链接失败，请手动复制。' : 'Failed to copy JSON link.')
    }
  }

  const revokeShare = async (shareId: string) => {
    const res = await fetch(`/api/shares/${encodeURIComponent(shareId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    })
    if (res.ok) {
      setShares(prev => prev.filter(item => item.shareId !== shareId))
      notify('success', zh ? '分享链接已撤销，访客会话已断开。' : 'Share revoked.')
    }
  }

  const normalized = query.trim().toLocaleLowerCase()
  const filteredShares = useMemo(
    () =>
      shares.filter(share =>
        normalized === ''
        || `${share.title ?? ''} ${share.providerId} ${share.remoteSessionId} ${share.shareId}`
          .toLocaleLowerCase()
          .includes(normalized)
      ),
    [normalized, shares],
  )

  return (
    <section
      className="cxh-tdesign-root cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
      data-manager-share-links-page="true"
    >
      <SearchToolbar
        value={query}
        onChange={setQuery}
        placeholder={zh ? '搜索分享标题、会话或链接 ID…' : 'Search share title, session, or link ID…'}
        aria-label={zh ? '搜索分享链接' : 'Search share links'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
      />

      <ManagerBrowseResults
        className="cxacc-collection-list"
        role="list"
        data-accounts-section="shares-list"
      >
        {loading
          ? (
            <LoadingState
              variant="page"
              className="cxacc-loading-state"
              label={zh ? '正在读取分享链接…' : 'Loading share links…'}
            />
          )
          : loadFailed && shares.length === 0
          ? (
            <EmptyState
              icon="external-link"
              state="error"
              title={zh ? '暂时无法读取分享链接' : 'Could not load share links'}
              description={zh ? '请检查服务连接后重试。' : 'Check the service connection and try again.'}
              action={{ label: zh ? '重试' : 'Retry', onClick: () => void loadShares() }}
            />
          )
          : filteredShares.length === 0
          ? (
            <EmptyState
              icon="external-link"
              state={normalized ? 'search' : 'empty'}
              title={normalized
                ? (zh ? '没有匹配的分享链接' : 'No matching share links')
                : (zh ? '暂无生效中的匿名分享链接' : 'No active anonymous share links')}
              description={normalized
                ? (zh ? '尝试更换关键词或清除筛选条件。' : 'Try a different keyword or clear the search filter.')
                : (zh
                  ? '在对话中创建的匿名只读分享链接会展示在这里，可随时复制或撤销。'
                  : 'Anonymous share links created from conversations appear here so you can copy or revoke them.')}
              action={normalized
                ? { label: zh ? '清除搜索' : 'Clear search', onClick: () => setQuery('') }
                : undefined}
            />
          )
          : filteredShares.map(share => {
            const jsonUrl = share.jsonUrl ?? (share.url ? `${share.url}.json` : undefined)
            const jsonCopied = copiedShareJsonId === share.shareId
            return (
              <div
                key={share.shareId}
                className="cxacc-collection-card"
                role="listitem"
                data-share-id={share.shareId}
                data-row-actions-host="true"
              >
                <span className="cxacc-card-icon" aria-hidden="true">
                  <HostIcon token="host:link" surfaceToken="host:link" size={16} />
                </span>
                <div className="cxacc-row-main">
                  <div className="cxacc-title-line">
                    <span className="cxacc-item-title">
                      {share.title || `${share.providerId}::${share.remoteSessionId}`}
                    </span>
                    <span className="cxacc-pill" data-tone="neutral">
                      {share.allowLiveStream ? (zh ? '实时' : 'Live') : (zh ? '静态' : 'Static')}
                    </span>
                    <span className="cxacc-pill" data-tone="success">
                      {formatShareExpiry(share.expiresAt, zh)}
                    </span>
                  </div>
                  <code className="cxacc-item-meta">
                    {share.providerId}::{share.remoteSessionId} · {share.shareId}
                  </code>
                </div>
                <RowActions
                  reveal="hover"
                  label={zh ? '分享链接操作' : 'Share link actions'}
                >
                  <RowActionButton
                    data-share-copy-btn={share.shareId}
                    copied={copiedShareId === share.shareId}
                    disabled={!share.url}
                    label={zh ? '复制分享链接' : 'Copy share link'}
                    tooltip={!share.url
                      ? (zh ? '旧链接未保存原文，请重新生成' : 'Legacy link has no stored URL; regenerate to copy')
                      : copiedShareId === share.shareId
                      ? (zh ? '已复制' : 'Copied')
                      : (zh ? '复制链接' : 'Copy link')}
                    customIcon={
                      <HostIcon token={copiedShareId === share.shareId ? 'control.check' : 'copy'} size={14} />
                    }
                    onClick={() => {
                      if (share.url) void copyShareUrl(share.shareId, share.url)
                    }}
                  />
                  <RowActionButton
                    data-share-copy-json-btn={share.shareId}
                    copied={jsonCopied}
                    disabled={!jsonUrl}
                    label={zh ? '复制 JSON 链接' : 'Copy JSON link'}
                    tooltip={!jsonUrl
                      ? (zh
                        ? '旧链接未保存原文，请重新生成'
                        : 'Legacy link has no stored URL; regenerate to copy')
                      : jsonCopied
                      ? (zh ? '已复制' : 'Copied')
                      : (zh ? '复制 JSON 链接' : 'Copy JSON link')}
                    customIcon={jsonCopied
                      ? <HostIcon token="control.check" size={14} />
                      : (
                        <svg
                          viewBox="0 0 24 24"
                          width={14}
                          height={14}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" />
                          <path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />
                        </svg>
                      )}
                    onClick={() => {
                      if (jsonUrl) void copyShareJsonUrl(share.shareId, jsonUrl)
                    }}
                  />
                  <RowActionButton
                    tone="danger"
                    icon="delete"
                    data-share-revoke-btn={share.shareId}
                    label={zh ? '撤销分享链接' : 'Revoke share link'}
                    tooltip={zh ? '撤销链接' : 'Revoke link'}
                    onClick={() => void revokeShare(share.shareId)}
                  />
                </RowActions>
              </div>
            )
          })}
      </ManagerBrowseResults>
    </section>
  )
}
